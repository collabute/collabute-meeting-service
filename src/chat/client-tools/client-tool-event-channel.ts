import type { StreamEvent } from '../../ai/vercel-ai.service';
import type { ArtifactStreamEvent } from '../artifacts/artifact.types';
import type { ClientToolCallStreamEvent } from './client-tool.types';

/** Events a tool emits while it runs: client-tool calls and artifact progress. */
export type ToolSideEvent = ClientToolCallStreamEvent | ArtifactStreamEvent;

function toolCallIdOf(event: ToolSideEvent): string {
  return event.type === 'artifact' ? event.artifact.toolCallId : event.clientToolCall.toolCallId;
}

/**
 * Per-request queue for events tools emit while they run (browser-agent
 * client calls, createArtifact progress).
 *
 * Tool `execute()` runs inside the AI SDK while `streamChat` is suspended on the
 * model event stream, so it cannot `yield` directly. Tools push events here and
 * `mergeClientToolEvents` interleaves them into the SSE stream.
 */
export class ClientToolEventChannel {
  private readonly queue: ToolSideEvent[] = [];
  private waiter: ((event: ToolSideEvent) => void) | null = null;

  push(event: ToolSideEvent): void {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(event);
      return;
    }
    this.queue.push(event);
  }

  next(): Promise<ToolSideEvent> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}

// The model's `tool_call` chunk and the tool's execute() start together, so a
// tool event can reach the channel before its tool_call reaches us. Hold it
// briefly so the desktop always sees tool_call first.
const HOLD_FOR_TOOL_CALL_MS = 1_000;

type Pulled =
  | { kind: 'source'; result: IteratorResult<StreamEvent> }
  | { kind: 'client'; event: ToolSideEvent }
  | { kind: 'flush' };

/**
 * Interleave model stream events with tool side events. Ends when the model
 * stream ends; events still queued at that point belong to no running tool.
 */
export async function* mergeClientToolEvents(
  source: AsyncGenerator<StreamEvent>,
  channel: ClientToolEventChannel,
): AsyncGenerator<StreamEvent | ToolSideEvent> {
  const seenToolCallIds = new Set<string>();
  // Artifact progress can send several events before tool_call arrives; keep order.
  const held = new Map<string, ToolSideEvent[]>();
  let sourceNext: Promise<Pulled> | null = null;
  let clientNext: Promise<Pulled> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushNext: Promise<Pulled> | null = null;

  const armFlush = (): void => {
    if (flushNext) return;
    flushNext = new Promise<Pulled>((resolve) => {
      flushTimer = setTimeout(() => resolve({ kind: 'flush' }), HOLD_FOR_TOOL_CALL_MS);
    });
  };

  try {
    while (true) {
      sourceNext ??= source.next().then((result) => ({ kind: 'source', result }) as Pulled);
      clientNext ??= channel.next().then((event) => ({ kind: 'client', event }) as Pulled);
      const pending = [sourceNext, clientNext, ...(flushNext ? [flushNext] : [])];
      const pulled = await Promise.race(pending);

      if (pulled.kind === 'source') {
        sourceNext = null;
        if (pulled.result.done) {
          return;
        }
        const event = pulled.result.value;
        if (event.type === 'tool_call' && event.toolCall?.id) {
          seenToolCallIds.add(event.toolCall.id);
        }
        yield event;
        if (event.type === 'tool_call' && event.toolCall?.id) {
          const waiting = held.get(event.toolCall.id);
          if (waiting) {
            held.delete(event.toolCall.id);
            yield* waiting;
          }
        }
        continue;
      }

      if (pulled.kind === 'client') {
        clientNext = null;
        const toolCallId = toolCallIdOf(pulled.event);
        if (seenToolCallIds.has(toolCallId)) {
          yield pulled.event;
        } else {
          held.set(toolCallId, [...(held.get(toolCallId) ?? []), pulled.event]);
          armFlush();
        }
        continue;
      }

      // Flush: the matching tool_call never arrived in time; send anyway so the
      // desktop is not left waiting on the server.
      flushNext = null;
      flushTimer = null;
      for (const events of held.values()) {
        yield* events;
      }
      held.clear();
    }
  } finally {
    if (flushTimer) clearTimeout(flushTimer);
    // An async generator queues return() behind a pending next(). Don't block
    // the consumer's exit on a model step that is still running.
    if (sourceNext) {
      void sourceNext.then(() => source.return?.(undefined)).catch(() => undefined);
    } else {
      await source.return?.(undefined);
    }
  }
}
