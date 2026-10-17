import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, asc, eq, gt, lte, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureTranscriptReindexEvents,
  meetingCaptureTranscriptRevisions,
  meetingProcessingOutbox,
} from '../../database';
import { createId } from '../../database/schema/utils';
import { InngestService } from '../../inngest/inngest.service';
import { processInstanceId } from '../../common/process-instance-id';

export const TRANSCRIPT_REINDEX_OUTBOX = Symbol('TRANSCRIPT_REINDEX_OUTBOX');
export const TRANSCRIPT_REINDEX_WORKER_CONFIG = Symbol('TRANSCRIPT_REINDEX_WORKER_CONFIG');

export interface ClaimedTranscriptReindexEvent {
  eventId: string;
  organizationId: string;
  sessionId: string;
  meetingId: string;
  revisionId: string;
  processingGeneration: number;
  leaseGeneration: number;
  leaseToken: string;
}

export interface TranscriptReindexOutbox {
  claimDue(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedTranscriptReindexEvent | null>;
  complete(claim: ClaimedTranscriptReindexEvent, now: Date): Promise<boolean>;
  retryOrDeadLetter(
    claim: ClaimedTranscriptReindexEvent,
    retryAt: Date | null,
    now: Date,
  ): Promise<boolean>;
}

export interface TranscriptReindexWorkerConfig {
  enabled: boolean;
  workerId: string;
  leaseMs: number;
  retryBaseMs: number;
  maxEventsPerTick: number;
}

function token(): string {
  return randomBytes(32).toString('base64url');
}
function tokenHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function bounded(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}
export function transcriptReindexWorkerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TranscriptReindexWorkerConfig {
  return {
    enabled:
      env.MEETING_CAPTURE_ENABLED === 'true' && env.RECALL_TRANSCRIPT_REINDEX_ENABLED === 'true',
    workerId:
      env.RECALL_TRANSCRIPT_REINDEX_WORKER_ID?.trim() || `reindex-${processInstanceId(env)}`,
    leaseMs: bounded(env.RECALL_TRANSCRIPT_REINDEX_LEASE_MS, 60_000, 1_000, 300_000),
    retryBaseMs: bounded(env.RECALL_TRANSCRIPT_REINDEX_RETRY_BASE_MS, 5_000, 1_000, 3_600_000),
    maxEventsPerTick: bounded(env.RECALL_TRANSCRIPT_REINDEX_MAX_EVENTS_PER_TICK, 4, 1, 32),
  };
}

/** Inserts only opaque tenant/session/meeting/revision routing identifiers. */
export async function enqueueTranscriptReindexInTransaction(
  tx: Pick<DrizzleService['db'], 'insert'>,
  input: {
    organizationId: string;
    sessionId: string;
    meetingId: string;
    revisionId: string;
    now: Date;
  },
): Promise<void> {
  await tx
    .insert(meetingCaptureTranscriptReindexEvents)
    .values({
      id: createId(),
      organizationId: input.organizationId,
      sessionId: input.sessionId,
      meetingId: input.meetingId,
      revisionId: input.revisionId,
      status: 'PENDING',
      nextRunAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoNothing({
      target: [
        meetingCaptureTranscriptReindexEvents.organizationId,
        meetingCaptureTranscriptReindexEvents.revisionId,
      ],
    });
}

@Injectable()
export class TranscriptReindexOutboxRepository implements TranscriptReindexOutbox {
  constructor(private readonly drizzle: DrizzleService) {}

  async claimDue(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedTranscriptReindexEvent | null> {
    if (
      !workerId.trim() ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1_000 ||
      leaseMs > 300_000
    ) {
      throw new Error('Transcript reindex claim is invalid');
    }
    return this.drizzle.db.transaction(async (tx) => {
      await tx
        .update(meetingCaptureTranscriptReindexEvents)
        .set({
          status: 'DEAD_LETTER',
          deadLetteredAt: now,
          nextRunAt: null,
          leaseTokenSha256: null,
          leaseExpiresAt: null,
          lastErrorCode: 'LEASE_EXHAUSTED',
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureTranscriptReindexEvents.status, 'LEASED'),
            lte(meetingCaptureTranscriptReindexEvents.leaseExpiresAt, sql`clock_timestamp()`),
            eq(
              meetingCaptureTranscriptReindexEvents.attemptCount,
              meetingCaptureTranscriptReindexEvents.maxAttempts,
            ),
          ),
        );
      // A newer canonical transcript may supersede an event before it reaches
      // the head of the queue. Terminalize that obsolete row and keep scanning
      // in the same transaction so it can never starve the newer revision.
      for (;;) {
        const [event] = await tx
          .select()
          .from(meetingCaptureTranscriptReindexEvents)
          .where(
            and(
              or(
                and(
                  eq(meetingCaptureTranscriptReindexEvents.status, 'PENDING'),
                  lte(meetingCaptureTranscriptReindexEvents.nextRunAt, now),
                ),
                and(
                  eq(meetingCaptureTranscriptReindexEvents.status, 'LEASED'),
                  lte(meetingCaptureTranscriptReindexEvents.leaseExpiresAt, sql`clock_timestamp()`),
                ),
              ),
            ),
          )
          .orderBy(
            asc(meetingCaptureTranscriptReindexEvents.nextRunAt),
            asc(meetingCaptureTranscriptReindexEvents.createdAt),
          )
          .limit(1)
          .for('update', { skipLocked: true });
        if (!event || event.attemptCount >= event.maxAttempts) return null;
        const [revision] = await tx
          .select({ id: meetingCaptureTranscriptRevisions.id })
          .from(meetingCaptureTranscriptRevisions)
          .where(
            and(
              eq(meetingCaptureTranscriptRevisions.id, event.revisionId),
              eq(meetingCaptureTranscriptRevisions.organizationId, event.organizationId),
              eq(meetingCaptureTranscriptRevisions.sessionId, event.sessionId),
              eq(meetingCaptureTranscriptRevisions.status, 'CANONICAL'),
            ),
          )
          .limit(1)
          .for('update');
        if (!revision) {
          const terminalized = await tx
            .update(meetingCaptureTranscriptReindexEvents)
            .set({
              status: 'COMPLETED',
              leaseTokenSha256: null,
              leaseExpiresAt: null,
              nextRunAt: null,
              completedAt: now,
              lastErrorCode: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(meetingCaptureTranscriptReindexEvents.id, event.id),
                eq(meetingCaptureTranscriptReindexEvents.organizationId, event.organizationId),
                eq(meetingCaptureTranscriptReindexEvents.status, event.status),
                eq(meetingCaptureTranscriptReindexEvents.leaseGeneration, event.leaseGeneration),
                ...(event.status === 'LEASED'
                  ? [
                      lte(
                        meetingCaptureTranscriptReindexEvents.leaseExpiresAt,
                        sql`clock_timestamp()`,
                      ),
                    ]
                  : []),
              ),
            );
          if ((terminalized.rowCount ?? 0) !== 1) {
            throw new Error('Transcript reindex stale-event CAS lost');
          }
          continue;
        }
        const [processingEvent] = await tx
          .select({ processingGeneration: meetingProcessingOutbox.processingGeneration })
          .from(meetingProcessingOutbox)
          .where(
            and(
              eq(meetingProcessingOutbox.organizationId, event.organizationId),
              eq(meetingProcessingOutbox.transcriptRevisionId, event.revisionId),
            ),
          )
          .limit(1);
        const leaseToken = token();
        const leaseGeneration = event.leaseGeneration + 1;
        const updated = await tx
          .update(meetingCaptureTranscriptReindexEvents)
          .set({
            status: 'LEASED',
            attemptCount: event.attemptCount + 1,
            leaseGeneration,
            leaseTokenSha256: tokenHash(leaseToken),
            leaseExpiresAt: new Date(now.getTime() + leaseMs),
            nextRunAt: null,
            lastErrorCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(meetingCaptureTranscriptReindexEvents.id, event.id),
              eq(meetingCaptureTranscriptReindexEvents.organizationId, event.organizationId),
              eq(meetingCaptureTranscriptReindexEvents.status, event.status),
              eq(meetingCaptureTranscriptReindexEvents.leaseGeneration, event.leaseGeneration),
              ...(event.status === 'LEASED'
                ? [
                    lte(
                      meetingCaptureTranscriptReindexEvents.leaseExpiresAt,
                      sql`clock_timestamp()`,
                    ),
                  ]
                : []),
            ),
          );
        if ((updated.rowCount ?? 0) !== 1) throw new Error('Transcript reindex lease CAS lost');
        return {
          eventId: event.id,
          organizationId: event.organizationId,
          sessionId: event.sessionId,
          meetingId: event.meetingId,
          revisionId: event.revisionId,
          processingGeneration: processingEvent?.processingGeneration ?? 0,
          leaseGeneration,
          leaseToken,
        };
      }
    });
  }

  async complete(claim: ClaimedTranscriptReindexEvent, now: Date): Promise<boolean> {
    const updated = await this.drizzle.db
      .update(meetingCaptureTranscriptReindexEvents)
      .set({
        status: 'COMPLETED',
        leaseTokenSha256: null,
        leaseExpiresAt: null,
        nextRunAt: null,
        completedAt: now,
        lastErrorCode: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(meetingCaptureTranscriptReindexEvents.id, claim.eventId),
          eq(meetingCaptureTranscriptReindexEvents.organizationId, claim.organizationId),
          eq(meetingCaptureTranscriptReindexEvents.status, 'LEASED'),
          eq(meetingCaptureTranscriptReindexEvents.leaseGeneration, claim.leaseGeneration),
          eq(meetingCaptureTranscriptReindexEvents.leaseTokenSha256, tokenHash(claim.leaseToken)),
          gt(meetingCaptureTranscriptReindexEvents.leaseExpiresAt, sql`clock_timestamp()`),
        ),
      );
    return (updated.rowCount ?? 0) === 1;
  }

  async retryOrDeadLetter(
    claim: ClaimedTranscriptReindexEvent,
    retryAt: Date | null,
    now: Date,
  ): Promise<boolean> {
    return this.drizzle.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(meetingCaptureTranscriptReindexEvents)
        .where(
          and(
            eq(meetingCaptureTranscriptReindexEvents.id, claim.eventId),
            eq(meetingCaptureTranscriptReindexEvents.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !current ||
        current.status !== 'LEASED' ||
        current.leaseGeneration !== claim.leaseGeneration ||
        current.leaseTokenSha256 !== tokenHash(claim.leaseToken)
      )
        return false;
      const terminal = retryAt === null || current.attemptCount >= current.maxAttempts;
      const updated = await tx
        .update(meetingCaptureTranscriptReindexEvents)
        .set(
          terminal
            ? {
                status: 'DEAD_LETTER',
                leaseTokenSha256: null,
                leaseExpiresAt: null,
                nextRunAt: null,
                deadLetteredAt: now,
                lastErrorCode:
                  current.attemptCount >= current.maxAttempts
                    ? 'LEASE_EXHAUSTED'
                    : 'REINDEX_FAILED',
                updatedAt: now,
              }
            : {
                status: 'PENDING',
                leaseTokenSha256: null,
                leaseExpiresAt: null,
                nextRunAt: retryAt,
                lastErrorCode: 'REINDEX_FAILED',
                updatedAt: now,
              },
        )
        .where(
          and(
            eq(meetingCaptureTranscriptReindexEvents.id, claim.eventId),
            eq(meetingCaptureTranscriptReindexEvents.organizationId, claim.organizationId),
            eq(meetingCaptureTranscriptReindexEvents.status, 'LEASED'),
            eq(meetingCaptureTranscriptReindexEvents.leaseGeneration, claim.leaseGeneration),
            eq(meetingCaptureTranscriptReindexEvents.leaseTokenSha256, tokenHash(claim.leaseToken)),
            gt(meetingCaptureTranscriptReindexEvents.leaseExpiresAt, sql`clock_timestamp()`),
          ),
        );
      return (updated.rowCount ?? 0) === 1;
    });
  }
}

@Injectable()
export class TranscriptReindexOutboxWorker {
  private readonly logger = new Logger(TranscriptReindexOutboxWorker.name);
  private ticking = false;
  constructor(
    @Inject(TRANSCRIPT_REINDEX_OUTBOX) private readonly events: TranscriptReindexOutbox,
    private readonly inngest: InngestService,
    @Inject(TRANSCRIPT_REINDEX_WORKER_CONFIG)
    private readonly config: TranscriptReindexWorkerConfig,
  ) {}
  @Cron('*/15 * * * * *') async scheduledTick(): Promise<void> {
    await this.runOnce();
  }
  async runOnce(): Promise<number> {
    if (!this.config.enabled || this.ticking) return 0;
    this.ticking = true;
    try {
      let processed = 0;
      while (processed < this.config.maxEventsPerTick) {
        const claim = await this.events.claimDue(
          this.config.workerId,
          new Date(),
          this.config.leaseMs,
        );
        if (!claim) break;
        processed += 1;
        try {
          await this.inngest.dispatchMeetingProcessing({
            organizationId: claim.organizationId,
            meetingId: claim.meetingId,
            processingGeneration: claim.processingGeneration,
            reindexRevisionId: claim.revisionId,
          });
          await this.events.complete(claim, new Date());
        } catch {
          const retryAt = new Date(
            Date.now() + this.config.retryBaseMs * Math.min(16, 2 ** (claim.leaseGeneration - 1)),
          );
          await this.events.retryOrDeadLetter(claim, retryAt, new Date());
          this.logger.warn(`Transcript reindex delivery failed for event ${claim.eventId}`);
        }
      }
      return processed;
    } finally {
      this.ticking = false;
    }
  }
}
