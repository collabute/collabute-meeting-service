import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type ScheduleKind = 'ONE_SHOT' | 'RECURRING';
export type ScheduleTrustMode = 'ask_first' | 'confirm_preview' | 'auto_execute';

export interface CreateScheduleInput {
  userId: string;
  organizationId: string;
  kind: ScheduleKind;
  name: string;
  prompt: string;
  timezone?: string;
  scheduleSpec:
    | { type: 'once'; runAt: string }
    | { type: 'cron'; expression: string }
    | { type: 'rrule'; rrule: string };
  deadlineSpec?: { type: 'absolute' | 'offset_hours'; value: string | number } | null;
  trustMode?: ScheduleTrustMode;
  delivery?: { inbox?: boolean; email?: boolean; slack?: boolean; imessage?: boolean };
  context?: Record<string, unknown> | null;
  source?: 'chat' | 'meeting' | 'manual';
  sourceMeetingId?: string | null;
}

export interface ScheduleRecord {
  id: string;
  organizationId: string;
  userId: string;
  kind: string;
  name: string;
  prompt: string;
  iconUrl?: string | null;
  status: string;
  timezone: string;
  scheduleSpec: unknown;
  deadlineSpec: unknown;
  trustMode: string;
  delivery: unknown;
  context: unknown;
  nextRunAt: string | null;
  lastRunAt: string | null;
  source: string;
  sourceMeetingId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  organizationId: string;
  userId: string;
  scheduledFor: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  deadlineAt: string | null;
  output: unknown;
  steps: unknown[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleRunBundle {
  run: ScheduleRunRecord;
  schedule: ScheduleRecord;
  // Absent on gateway builds that predate it.
  user?: { name: string | null };
}

const TIMEOUT = 30_000;

/**
 * Raised when a run lifecycle call (start/load/complete) cannot reach the gateway.
 * Thrown rather than swallowed so the Inngest step retries and the run does not
 * sit in `pending` while the workflow reports success.
 */
export class GatewayScheduleClientError extends Error {
  constructor(
    readonly path: string,
    readonly status: number | null,
    detail: string,
  ) {
    super(`Gateway ${path} failed${status ? ` (${status})` : ''}: ${detail}`);
    this.name = 'GatewayScheduleClientError';
  }
}

@Injectable()
export class GatewayScheduleClient {
  private readonly logger = new Logger(GatewayScheduleClient.name);
  private readonly gatewayUrl: string | undefined;
  private readonly internalKey: string | undefined;

  constructor(private readonly config: ConfigService) {
    this.gatewayUrl = this.config.get<string>('API_GATEWAY_URL');
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY');
  }

  isAvailable(): boolean {
    return Boolean(this.gatewayUrl && this.internalKey);
  }

  async createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord | null> {
    return this.postJson<ScheduleRecord>('/api/schedules/internal/create', input);
  }

  /** Resolves `null` only for a genuine 404 (run deleted); every other failure throws. */
  async getRun(runId: string): Promise<ScheduleRunBundle | null> {
    return this.requestOrThrow<ScheduleRunBundle>(
      'GET',
      `/api/schedules/internal/runs/${runId}`,
      undefined,
      { nullOn404: true },
    );
  }

  async startRun(runId: string): Promise<ScheduleRunRecord> {
    return this.requestOrThrow<ScheduleRunRecord>(
      'POST',
      `/api/schedules/internal/runs/${runId}/start`,
      {},
    );
  }

  async completeRun(
    runId: string,
    body: {
      status: 'completed' | 'failed' | 'partial';
      output?: Record<string, unknown> | null;
      steps?: unknown[];
      error?: string | null;
    },
  ): Promise<ScheduleRunRecord> {
    return this.requestOrThrow<ScheduleRunRecord>(
      'POST',
      `/api/schedules/internal/runs/${runId}/complete`,
      body,
    );
  }

  async deliverRunEmail(input: {
    userId: string;
    organizationId: string;
    scheduleId: string;
    runId: string;
    status: 'completed' | 'failed';
    title: string;
    description?: string;
    scheduleName?: string;
    timezone?: string;
    recurring?: boolean;
  }): Promise<void> {
    if (!this.gatewayUrl || !this.internalKey) {
      this.logger.warn('Gateway schedule client not configured');
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const response = await fetch(`${this.gatewayUrl}/api/schedules/internal/deliver-email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-key': this.internalKey,
        },
        body: JSON.stringify(input),
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger.warn(
          `Schedule email delivery request failed for run ${input.runId}: ${response.status}`,
        );
      }
    } catch (error) {
      // Soft-fail: email delivery must never fail the schedule run itself.
      this.logger.warn(
        `Schedule email delivery error for run ${input.runId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async requestOrThrow<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    options: { nullOn404: true },
  ): Promise<T | null>;
  private async requestOrThrow<T>(method: 'GET' | 'POST', path: string, body: unknown): Promise<T>;
  private async requestOrThrow<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    options?: { nullOn404: true },
  ): Promise<T | null> {
    if (!this.gatewayUrl || !this.internalKey) {
      throw new GatewayScheduleClientError(
        path,
        null,
        'API_GATEWAY_URL / INTERNAL_SERVICE_KEY not configured',
      );
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);
    try {
      const response = await fetch(`${this.gatewayUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalKey,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (response.status === 404 && options?.nullOn404) {
        return null;
      }
      if (!response.ok) {
        const errorBody = await response.text().catch(() => 'Unknown error');
        throw new GatewayScheduleClientError(path, response.status, errorBody);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof GatewayScheduleClientError) throw error;
      throw new GatewayScheduleClientError(path, null, String(error));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async postJson<T>(path: string, body: unknown): Promise<T | null> {
    if (!this.gatewayUrl || !this.internalKey) {
      this.logger.warn('Gateway schedule client not configured');
      return null;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);
    try {
      const response = await fetch(`${this.gatewayUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!response.ok) {
        const errorBody = await response.text().catch(() => 'Unknown error');
        this.logger.error(`Gateway POST ${path} failed: ${response.status} - ${errorBody}`);
        return null;
      }
      return (await response.json()) as T;
    } catch (error) {
      clearTimeout(timeoutId);
      this.logger.error(`Gateway POST ${path} error: ${String(error)}`);
      return null;
    }
  }
}
