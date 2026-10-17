import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { processInstanceId } from '../../common/process-instance-id';
import type {
  ClaimedTranscriptIngestionJob,
  TranscriptIngestionJobErrorCode,
} from './transcript-ingestion-job.repository';

export const TRANSCRIPT_INGESTION_EXECUTOR = Symbol('TRANSCRIPT_INGESTION_EXECUTOR');
/** This is supplied only by the module that binds the real secure executor. */
export const TRANSCRIPT_INGESTION_EXECUTOR_READY = Symbol('TRANSCRIPT_INGESTION_EXECUTOR_READY');
export const TRANSCRIPT_INGESTION_JOB_STORE = Symbol('TRANSCRIPT_INGESTION_JOB_STORE');

/** The executor owns secure download, strict parsing, atomic canonical promotion, and reindex emission. */
export interface TranscriptIngestionExecutor {
  execute(claim: ClaimedTranscriptIngestionJob, signal?: AbortSignal): Promise<void>;
}

export interface TranscriptIngestionJobStore {
  claimDue(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedTranscriptIngestionJob | null>;
  complete(claim: ClaimedTranscriptIngestionJob, now: Date): Promise<boolean>;
  renewLease(
    claim: ClaimedTranscriptIngestionJob,
    now: Date,
    leaseMs: number,
    deadlineAt: Date,
  ): Promise<boolean>;
  retryOrDeadLetter(
    claim: ClaimedTranscriptIngestionJob,
    errorCode: TranscriptIngestionJobErrorCode,
    retryAt: Date | null,
    now: Date,
  ): Promise<boolean>;
}

export interface TranscriptIngestionWorkerConfig {
  enabled: boolean;
  workerId: string;
  leaseMs: number;
  retryBaseMs: number;
  maxJobsPerTick: number;
  /** Always shorter than a lease so an abort has time to settle before recovery. */
  operationTimeoutMs: number;
}

export const TRANSCRIPT_INGESTION_WORKER_CONFIG = Symbol('TRANSCRIPT_INGESTION_WORKER_CONFIG');

/**
 * The executor may still be unwinding after this is thrown. It is therefore
 * deliberately not retried or completed by this worker: renewal has stopped
 * and the durable lease is left for normal recovery.
 */
export class TranscriptIngestionLeaseDeadlineError extends Error {
  constructor() {
    super('Transcript ingestion operation exceeded its bounded deadline');
    this.name = 'TranscriptIngestionLeaseDeadlineError';
  }
}

function bounded(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function transcriptIngestionWorkerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TranscriptIngestionWorkerConfig {
  return {
    // A separate flag makes the queue safe to deploy before credentials and the
    // canonical writer are enabled. Capture itself remains the outer kill switch.
    enabled:
      env.MEETING_CAPTURE_ENABLED === 'true' && env.RECALL_TRANSCRIPT_INGESTION_ENABLED === 'true',
    workerId:
      env.RECALL_TRANSCRIPT_INGESTION_WORKER_ID?.trim() || `meeting-${processInstanceId(env)}`,
    leaseMs: bounded(env.RECALL_TRANSCRIPT_INGESTION_LEASE_MS, 90_000, 1_000, 300_000),
    retryBaseMs: bounded(env.RECALL_TRANSCRIPT_INGESTION_RETRY_BASE_MS, 5_000, 1_000, 3_600_000),
    maxJobsPerTick: bounded(env.RECALL_TRANSCRIPT_INGESTION_MAX_JOBS_PER_TICK, 4, 1, 32),
    operationTimeoutMs: Math.max(
      500,
      Math.floor(bounded(env.RECALL_TRANSCRIPT_INGESTION_LEASE_MS, 90_000, 1_000, 300_000) * 0.8),
    ),
  };
}

function errorCode(error: unknown): TranscriptIngestionJobErrorCode {
  const message = error instanceof Error ? error.message : '';
  if (/rate|429/i.test(message)) return 'PROVIDER_RATE_LIMIT';
  if (/auth|401|403/i.test(message)) return 'PROVIDER_AUTH';
  if (/not found|not ready|404/i.test(message)) return 'ARTIFACT_NOT_READY';
  if (
    /parse|payload|content type|transcript content|byte limit|lineage|completed transcript/i.test(
      message,
    )
  ) {
    return 'PAYLOAD_INVALID';
  }
  if (/timeout|network|unavailable|5\d\d/i.test(message)) return 'PROVIDER_UNAVAILABLE';
  return 'INTERNAL_RETRYABLE';
}

/** Never log provider payloads, signed URLs, or database query text. */
function safeFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^Recall (artifact|transcript|completed transcript)/.test(message)) return message;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    const code = typeof candidate.code === 'string' ? candidate.code : null;
    const constraint = typeof candidate.constraint === 'string' ? candidate.constraint : null;
    if (constraint) return code ? `database:${code}:${constraint}` : `database:${constraint}`;
    if (code) return `database:${code}`;
    current = candidate.cause;
  }
  return error instanceof Error ? error.name : 'unknown';
}

@Injectable()
export class TranscriptIngestionWorker {
  private readonly logger = new Logger(TranscriptIngestionWorker.name);
  private ticking = false;

  constructor(
    @Inject(TRANSCRIPT_INGESTION_JOB_STORE) private readonly jobs: TranscriptIngestionJobStore,
    @Inject(TRANSCRIPT_INGESTION_EXECUTOR) private readonly executor: TranscriptIngestionExecutor,
    @Inject(TRANSCRIPT_INGESTION_WORKER_CONFIG)
    private readonly config: TranscriptIngestionWorkerConfig,
  ) {}

  @Cron('*/15 * * * * *')
  async scheduledTick(): Promise<void> {
    await this.runOnce();
  }

  async runOnce(now = new Date()): Promise<number> {
    if (!this.config.enabled || this.ticking) return 0;
    this.ticking = true;
    try {
      let processed = 0;
      while (processed < this.config.maxJobsPerTick) {
        const claim = await this.jobs.claimDue(
          this.config.workerId,
          new Date(),
          this.config.leaseMs,
        );
        if (!claim) break;
        processed += 1;
        try {
          await this.executeWithLease(claim);
          const completed = await this.jobs.complete(claim, new Date());
          if (!completed)
            this.logger.warn(`Transcript ingestion completion fence lost for job ${claim.jobId}`);
        } catch (error) {
          // A deadline is different from an ordinary provider failure. JS
          // cannot forcibly terminate an uncooperative promise, so after the
          // abort we must not extend, complete, retry, or dead-letter through
          // this claim. The lease is intentionally allowed to expire and a
          // later worker can recover it with a new token/generation.
          if (error instanceof TranscriptIngestionLeaseDeadlineError) {
            this.logger.warn(`Transcript ingestion deadline reached for job ${claim.jobId}`);
            continue;
          }
          const code = errorCode(error);
          const retryAt =
            code === 'PAYLOAD_INVALID' || code === 'PROVIDER_AUTH'
              ? null
              : new Date(
                  now.getTime() +
                    this.config.retryBaseMs * Math.min(16, 2 ** (claim.jobLeaseGeneration - 1)),
                );
          const recovered = await this.jobs.retryOrDeadLetter(claim, code, retryAt, new Date());
          if (!recovered)
            this.logger.warn(`Transcript ingestion recovery fence lost for job ${claim.jobId}`);
          else
            this.logger.warn(
              `Transcript ingestion failed job=${claim.jobId} code=${code} reason=${safeFailureReason(error)}`,
            );
        }
      }
      return processed;
    } finally {
      this.ticking = false;
    }
  }

  private async executeWithLease(claim: ClaimedTranscriptIngestionJob): Promise<void> {
    const controller = new AbortController();
    const deadlineAt = new Date(Date.now() + this.config.operationTimeoutMs);
    let leaseLost = false;
    let deadlineReached = false;
    let renewing: Promise<void> | null = null;
    const renew = async (): Promise<void> => {
      if (deadlineReached || leaseLost || renewing) return renewing ?? undefined;
      renewing = this.jobs
        .renewLease(claim, new Date(), this.config.leaseMs, deadlineAt)
        .then((renewed) => {
          if (!renewed) {
            leaseLost = true;
            controller.abort(new Error('Transcript ingestion lease fence was lost'));
          }
        })
        .catch(() => {
          // A worker that cannot renew must stop before its original lease can
          // be recovered by another process. The normal retry path will only
          // mutate if its old token/generation is still current.
          leaseLost = true;
          controller.abort(new Error('Transcript ingestion lease renewal failed'));
        })
        .finally(() => {
          renewing = null;
        });
      return renewing;
    };
    const heartbeatMs = Math.max(250, Math.floor(this.config.leaseMs / 3));
    const heartbeat = setInterval(() => void renew(), heartbeatMs);
    let timeout: NodeJS.Timeout | undefined;
    try {
      const execution = Promise.resolve().then(() =>
        this.executor.execute(claim, controller.signal),
      );
      await new Promise<void>((resolve, reject) => {
        timeout = setTimeout(() => {
          deadlineReached = true;
          clearInterval(heartbeat);
          controller.abort(new TranscriptIngestionLeaseDeadlineError());
          reject(new TranscriptIngestionLeaseDeadlineError());
        }, this.config.operationTimeoutMs);
        void execution.then(resolve, reject);
      });
      if (controller.signal.aborted || leaseLost) {
        throw controller.signal.reason ?? new Error('Transcript ingestion lease fence was lost');
      }
    } finally {
      clearInterval(heartbeat);
      if (timeout) clearTimeout(timeout);
      // Do not wait for a renewal after deadline expiry. It is DB-fenced by
      // its own deadline, while this invocation must yield so the job lease
      // can recover rather than being held by an uncooperative executor.
      if (!deadlineReached) {
        try {
          await renewing;
        } catch {
          // Renewal failures are converted into the abort fence above.
        }
      }
    }
  }
}
