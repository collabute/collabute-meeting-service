import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import type Redis from 'ioredis';
import { RedisService } from '../../redis';
import {
  clientToolAnsweredKey,
  clientToolCallKey,
  clientToolResultKey,
  type BrowserToolName,
  type ClientToolCallRecord,
  type ClientToolCallStreamEvent,
  type ClientToolResult,
  type ClientToolResultBody,
} from './client-tool.types';

/** Each pending call holds one blocked Redis connection, so cap them per instance. */
export const MAX_CONCURRENT_CLIENT_TOOL_WAITS = 50;
const MAX_IDLE_CONNECTIONS = 8;
const CALL_RECORD_TTL_MARGIN_SECONDS = 30;
/** How long a posted result waits in Redis for a server that may have moved on. */
const RESULT_TTL_SECONDS = 60;
/** JS-side guard in case BLPOP never returns (Redis stall, dropped socket). */
const BLPOP_GUARD_MARGIN_MS = 5_000;

const ABORTED = Symbol('aborted');

const ACCEPTED = 1;
const ALREADY_CLAIMED = -1;
// KEYS: call, answered, result. ARGV: userId, answered TTL, payload, result TTL.
// Returns 1 accepted, -1 already claimed, 0 call record gone.
const ACCEPT_RESULT_SCRIPT = `
  if redis.call("EXISTS", KEYS[1]) == 0 then
    return 0
  end
  if not redis.call("SET", KEYS[2], ARGV[1], "EX", ARGV[2], "NX") then
    return -1
  end
  redis.call("DEL", KEYS[1])
  redis.call("LPUSH", KEYS[3], ARGV[3])
  redis.call("EXPIRE", KEYS[3], ARGV[4])
  return 1
`;

export interface ClientToolCallInput {
  userId: string;
  organizationId: string;
  conversationId: string;
  /** The model's tool call id, echoed so the desktop can match tool_call events. */
  toolCallId: string;
  name: BrowserToolName;
  arguments: Record<string, unknown>;
  timeoutMs: number;
  emit: (event: ClientToolCallStreamEvent) => void;
  abortSignal?: AbortSignal;
}

export type AcceptClientToolResultOutcome = 'accepted' | 'not_found' | 'already_answered';

function errorResult(code: string, message: string): ClientToolResult {
  return { ok: false, error: { code, message } };
}

/**
 * Runs a tool on the client (desktop) and waits for its result.
 *
 * The call is announced on the chat SSE stream; the result comes back over
 * REST (`POST /chat/client-tool-result`), possibly on another instance, so the
 * hand-off goes through Redis: the controller LPUSHes, the waiter BLPOPs.
 */
@Injectable()
export class ClientToolBridge implements OnModuleDestroy {
  private readonly logger = new Logger(ClientToolBridge.name);
  private inFlight = 0;
  private readonly idleConnections: Redis[] = [];
  private readonly busyConnections = new Set<Redis>();

  constructor(private readonly redis: RedisService) {}

  async call(input: ClientToolCallInput): Promise<ClientToolResult> {
    if (input.abortSignal?.aborted) {
      return errorResult('STOPPED_BY_USER', 'The chat request was cancelled.');
    }
    if (!this.redis.isAvailable()) {
      return errorResult('INTERNAL', 'Browser actions are unavailable right now.');
    }
    if (this.inFlight >= MAX_CONCURRENT_CLIENT_TOOL_WAITS) {
      this.logger.warn(
        `[ClientTool] Rejecting ${input.name}: ${this.inFlight} client calls already waiting on this instance`,
      );
      return errorResult(
        'INTERNAL',
        'Too many browser actions are in progress right now. Try again in a moment.',
      );
    }

    this.inFlight += 1;
    const callId = createId();
    const startedAt = Date.now();
    try {
      const record: ClientToolCallRecord = {
        userId: input.userId,
        organizationId: input.organizationId,
        conversationId: input.conversationId,
        name: input.name,
        expiresAt: new Date(startedAt + input.timeoutMs).toISOString(),
      };
      await this.redis.setJSON(
        clientToolCallKey(callId),
        record,
        Math.ceil(input.timeoutMs / 1000) + CALL_RECORD_TTL_MARGIN_SECONDS,
      );

      input.emit({
        type: 'client_tool_call',
        clientToolCall: {
          callId,
          toolCallId: input.toolCallId,
          name: input.name,
          arguments: input.arguments,
          timeoutMs: input.timeoutMs,
        },
      });

      const raw = await this.waitForResult(callId, input.timeoutMs, input.abortSignal);
      if (raw === ABORTED) {
        return errorResult('STOPPED_BY_USER', 'The chat request was cancelled.');
      }
      if (raw === null) {
        this.logger.warn(
          `[ClientTool] ${input.name} timed out after ${input.timeoutMs}ms (callId=${callId})`,
        );
        return errorResult(
          'TIMEOUT',
          `The desktop app did not finish ${input.name} within ${Math.round(input.timeoutMs / 1000)}s.`,
        );
      }
      return this.parseResult(raw);
    } catch (error) {
      if (input.abortSignal?.aborted) {
        return errorResult('STOPPED_BY_USER', 'The chat request was cancelled.');
      }
      this.logger.error(
        `[ClientTool] ${input.name} failed (callId=${callId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return errorResult('INTERNAL', 'The browser action could not be completed.');
    } finally {
      this.inFlight -= 1;
      // A late result must not be accepted once nobody is waiting for it.
      await Promise.allSettled([
        this.redis.del(clientToolCallKey(callId)),
        this.redis.del(clientToolResultKey(callId)),
      ]);
    }
  }

  /**
   * Accept a result posted by the desktop. Single use: the first accepted post
   * wins, later posts for the same call get `already_answered`.
   */
  async acceptResult(
    userId: string,
    body: ClientToolResultBody,
  ): Promise<AcceptClientToolResultOutcome> {
    const callKey = clientToolCallKey(body.callId);
    const answeredKey = clientToolAnsweredKey(body.callId);
    const record = await this.redis.getJSON<ClientToolCallRecord>(callKey);

    if (!record) {
      // Answered calls have their record deleted; report 409 only to the owner.
      const answeredBy = await this.redis.get(answeredKey);
      return answeredBy === userId ? 'already_answered' : 'not_found';
    }
    if (record.userId !== userId) {
      return 'not_found';
    }

    const answeredTtlSeconds = Math.max(
      RESULT_TTL_SECONDS,
      Math.ceil((Date.parse(record.expiresAt) - Date.now()) / 1000) +
        CALL_RECORD_TTL_MARGIN_SECONDS,
    );
    const payload: ClientToolResult = body.ok
      ? { ok: true, result: body.result }
      : { ok: false, error: body.error };
    // Claim, delete the call, and push the result in one step. A partial
    // failure would leave the call claimed but unanswered: the desktop's retry
    // would get 409 and the waiting stream would run to its timeout.
    const outcome = await this.redis.evalScript(
      ACCEPT_RESULT_SCRIPT,
      [callKey, answeredKey, clientToolResultKey(body.callId)],
      [userId, answeredTtlSeconds, JSON.stringify(payload), RESULT_TTL_SECONDS],
    );
    if (outcome === ACCEPTED) {
      return 'accepted';
    }
    if (outcome === ALREADY_CLAIMED) {
      return 'already_answered';
    }
    // The call expired or was answered between the read above and the script.
    const answeredBy = await this.redis.get(answeredKey);
    return answeredBy === userId ? 'already_answered' : 'not_found';
  }

  async onModuleDestroy(): Promise<void> {
    for (const connection of [...this.idleConnections, ...this.busyConnections]) {
      connection.disconnect();
    }
    this.idleConnections.length = 0;
    this.busyConnections.clear();
  }

  private async waitForResult(
    callId: string,
    timeoutMs: number,
    abortSignal?: AbortSignal,
  ): Promise<string | null | typeof ABORTED> {
    if (abortSignal?.aborted) {
      return ABORTED;
    }
    const connection = this.acquireConnection();
    if (!connection) {
      throw new Error('Redis is not configured');
    }

    let reusable = true;
    let guardTimer: ReturnType<typeof setTimeout> | null = null;
    // A blocked BLPOP can't be cancelled; dropping the connection rejects it.
    const dropConnection = (): void => {
      reusable = false;
      connection.disconnect();
    };
    abortSignal?.addEventListener('abort', dropConnection, { once: true });

    try {
      const blpop = connection.blpop(
        clientToolResultKey(callId),
        Math.max(1, Math.ceil(timeoutMs / 1000)),
      );
      // If the guard wins, the dropped connection rejects BLPOP later; nobody awaits it.
      blpop.catch(() => undefined);
      const guard = new Promise<null>((resolve) => {
        guardTimer = setTimeout(() => {
          dropConnection();
          resolve(null);
        }, timeoutMs + BLPOP_GUARD_MARGIN_MS);
      });
      const popped = await Promise.race([blpop, guard]);
      return popped ? popped[1] : null;
    } catch (error) {
      reusable = false;
      if (abortSignal?.aborted) {
        return ABORTED;
      }
      throw error;
    } finally {
      if (guardTimer) clearTimeout(guardTimer);
      abortSignal?.removeEventListener('abort', dropConnection);
      this.releaseConnection(connection, reusable);
    }
  }

  private acquireConnection(): Redis | null {
    let connection = this.idleConnections.pop() ?? null;
    if (!connection) {
      connection = this.redis.createDedicatedConnection('client-tool-bridge');
      if (!connection) {
        return null;
      }
      connection.on('error', (error: Error) => {
        this.logger.warn(`[ClientTool] Redis wait connection error: ${error.message}`);
      });
    }
    this.busyConnections.add(connection);
    return connection;
  }

  private releaseConnection(connection: Redis, reusable: boolean): void {
    this.busyConnections.delete(connection);
    if (
      reusable &&
      connection.status === 'ready' &&
      this.idleConnections.length < MAX_IDLE_CONNECTIONS
    ) {
      this.idleConnections.push(connection);
      return;
    }
    connection.disconnect();
  }

  private parseResult(raw: string): ClientToolResult {
    try {
      const parsed = JSON.parse(raw) as Partial<ClientToolResult> | null;
      if (parsed && parsed.ok === true) {
        return { ok: true, result: (parsed as { result?: unknown }).result ?? null };
      }
      if (parsed && parsed.ok === false) {
        const error = (parsed as { error?: { code?: unknown; message?: unknown } }).error;
        return errorResult(
          typeof error?.code === 'string' ? error.code : 'INTERNAL',
          typeof error?.message === 'string' ? error.message : 'The browser action failed.',
        );
      }
    } catch {
      // fall through
    }
    return errorResult('INTERNAL', 'The desktop app returned an unreadable result.');
  }
}
