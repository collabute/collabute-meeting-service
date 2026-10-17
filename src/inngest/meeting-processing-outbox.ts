import { createHash, randomBytes } from 'node:crypto';
import { forwardRef, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, asc, eq, gt, lte, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureTranscriptRevisions,
  meetingProcessingOutbox,
  meetings,
} from '../database';
import { InngestService } from './inngest.service';
import { WebSocketService } from '../websocket/websocket.service';
import { processInstanceId } from '../common/process-instance-id';

export const MEETING_PROCESSING_OUTBOX = Symbol('MEETING_PROCESSING_OUTBOX');
export const MEETING_PROCESSING_WORKER_CONFIG = Symbol('MEETING_PROCESSING_WORKER_CONFIG');

export interface ClaimedMeetingProcessingEvent {
  eventId: string;
  organizationId: string;
  meetingId: string;
  processingGeneration: number;
  transcriptRevisionId: string | null;
  attemptCount: number;
  maxAttempts: number;
  leaseGeneration: number;
  leaseToken: string;
}

export interface MeetingProcessingOutboxStore {
  claimDue(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedMeetingProcessingEvent | null>;
  complete(claim: ClaimedMeetingProcessingEvent, now: Date): Promise<boolean>;
  retryOrDeadLetter(
    claim: ClaimedMeetingProcessingEvent,
    retryAt: Date | null,
    now: Date,
  ): Promise<'RETRY_SCHEDULED' | 'DEAD_LETTERED' | 'STALE'>;
}

export interface MeetingProcessingWorkerConfig {
  enabled: boolean;
  workerId: string;
  leaseMs: number;
  retryBaseMs: number;
  maxEventsPerTick: number;
}

function leaseToken(): string {
  return randomBytes(32).toString('base64url');
}

function leaseTokenHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function bounded(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export async function markActiveMeetingFailedForDeadLetter(
  tx: Pick<DrizzleService['db'], 'update'>,
  input: {
    organizationId: string;
    meetingId: string;
    processingGeneration: number;
  },
): Promise<boolean> {
  const updated = await tx
    .update(meetings)
    .set({ status: 'FAILED' })
    .where(
      and(
        eq(meetings.id, input.meetingId),
        eq(meetings.organizationId, input.organizationId),
        eq(meetings.activeProcessingGeneration, input.processingGeneration),
        or(eq(meetings.status, 'PROCESSING'), eq(meetings.status, 'TRANSCRIPT_READY')),
      ),
    )
    .returning({ id: meetings.id });
  return updated.length === 1;
}

interface DeadLetterFailureTransition {
  meetingId: string;
  title: string | null;
  createdBy: string | null;
  previousStatus: 'PROCESSING' | 'TRANSCRIPT_READY';
}

async function transitionActiveMeetingFailedForDeadLetter(
  tx: Pick<DrizzleService['db'], 'select' | 'update'>,
  input: {
    organizationId: string;
    meetingId: string;
    processingGeneration: number;
  },
): Promise<DeadLetterFailureTransition | null> {
  const [meeting] = await tx
    .select({
      title: meetings.title,
      createdBy: meetings.createdBy,
      status: meetings.status,
    })
    .from(meetings)
    .where(
      and(
        eq(meetings.id, input.meetingId),
        eq(meetings.organizationId, input.organizationId),
        eq(meetings.activeProcessingGeneration, input.processingGeneration),
        or(eq(meetings.status, 'PROCESSING'), eq(meetings.status, 'TRANSCRIPT_READY')),
      ),
    )
    .limit(1)
    .for('update');
  if (!meeting || (meeting.status !== 'PROCESSING' && meeting.status !== 'TRANSCRIPT_READY')) {
    return null;
  }

  const [updated] = await tx
    .update(meetings)
    .set({ status: 'FAILED' })
    .where(
      and(
        eq(meetings.id, input.meetingId),
        eq(meetings.organizationId, input.organizationId),
        eq(meetings.activeProcessingGeneration, input.processingGeneration),
        eq(meetings.status, meeting.status),
      ),
    )
    .returning({ id: meetings.id });
  return updated
    ? {
        meetingId: input.meetingId,
        title: meeting.title,
        createdBy: meeting.createdBy,
        previousStatus: meeting.status,
      }
    : null;
}

export function meetingProcessingDeadLetterMetadata(
  claim: Pick<
    ClaimedMeetingProcessingEvent,
    | 'eventId'
    | 'organizationId'
    | 'meetingId'
    | 'processingGeneration'
    | 'attemptCount'
  >,
  errorCode: 'PROCESSING_FAILED' | 'LEASE_EXHAUSTED',
): Record<string, string | number> {
  return {
    eventId: claim.eventId.slice(0, 128),
    organizationId: claim.organizationId.slice(0, 128),
    meetingId: claim.meetingId.slice(0, 128),
    processingGeneration: claim.processingGeneration,
    attemptCount: claim.attemptCount,
    errorCode,
  };
}

export function meetingProcessingWorkerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): MeetingProcessingWorkerConfig {
  return {
    enabled: true,
    workerId:
      env.MEETING_PROCESSING_WORKER_ID?.trim() || `meeting-processing-${processInstanceId(env)}`,
    leaseMs: bounded(env.MEETING_PROCESSING_LEASE_MS, 60_000, 1_000, 300_000),
    retryBaseMs: bounded(env.MEETING_PROCESSING_RETRY_BASE_MS, 5_000, 1_000, 3_600_000),
    maxEventsPerTick: bounded(env.MEETING_PROCESSING_MAX_EVENTS_PER_TICK, 4, 1, 32),
  };
}

@Injectable()
export class MeetingProcessingOutboxRepository implements MeetingProcessingOutboxStore {
  private readonly logger = new Logger(MeetingProcessingOutboxRepository.name);

  constructor(
    private readonly drizzle: DrizzleService,
    @Optional()
    @Inject(forwardRef(() => WebSocketService))
    private readonly websocket?: WebSocketService,
  ) {}

  async claimDue(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedMeetingProcessingEvent | null> {
    if (
      !workerId.trim() ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1_000 ||
      leaseMs > 300_000
    ) {
      throw new Error('Meeting processing claim is invalid');
    }

    const failedMeetings: DeadLetterFailureTransition[] = [];
    const claim = await this.drizzle.db.transaction(async (tx) => {
      for (;;) {
        const [event] = await tx
          .select()
          .from(meetingProcessingOutbox)
          .where(
            or(
              and(
                eq(meetingProcessingOutbox.status, 'PENDING'),
                lte(meetingProcessingOutbox.nextRunAt, now),
              ),
              and(
                eq(meetingProcessingOutbox.status, 'LEASED'),
                lte(meetingProcessingOutbox.leaseExpiresAt, sql`clock_timestamp()`),
              ),
            ),
          )
          .orderBy(
            asc(meetingProcessingOutbox.nextRunAt),
            asc(meetingProcessingOutbox.createdAt),
          )
          .limit(1)
          .for('update', { skipLocked: true });
        if (!event) return null;
        const [meeting] = await tx
          .select({ processingGeneration: meetings.activeProcessingGeneration })
          .from(meetings)
          .where(
            and(
              eq(meetings.id, event.meetingId),
              eq(meetings.organizationId, event.organizationId),
            ),
          )
          .limit(1)
          .for('update');
        const [canonicalRevision] = event.transcriptRevisionId
          ? await tx
              .select({ id: meetingCaptureTranscriptRevisions.id })
              .from(meetingCaptureTranscriptRevisions)
              .where(
                and(
                  eq(meetingCaptureTranscriptRevisions.id, event.transcriptRevisionId),
                  eq(meetingCaptureTranscriptRevisions.organizationId, event.organizationId),
                  eq(meetingCaptureTranscriptRevisions.sessionId, event.captureSessionId!),
                  eq(meetingCaptureTranscriptRevisions.status, 'CANONICAL'),
                ),
              )
              .limit(1)
              .for('update')
          : [null];
        const superseded =
          !meeting ||
          meeting.processingGeneration !== event.processingGeneration ||
          (event.transcriptRevisionId !== null && !canonicalRevision);
        if (superseded) {
          const terminalized = await tx
            .update(meetingProcessingOutbox)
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
                eq(meetingProcessingOutbox.id, event.id),
                eq(meetingProcessingOutbox.organizationId, event.organizationId),
                eq(meetingProcessingOutbox.status, event.status),
                eq(meetingProcessingOutbox.leaseGeneration, event.leaseGeneration),
                ...(event.status === 'LEASED'
                  ? [lte(meetingProcessingOutbox.leaseExpiresAt, sql`clock_timestamp()`)]
                  : []),
              ),
            );
          if ((terminalized.rowCount ?? 0) !== 1) {
            throw new Error('Meeting processing superseded-event CAS lost');
          }
          continue;
        }
        if (event.attemptCount >= event.maxAttempts) {
          const deadLettered = await tx
            .update(meetingProcessingOutbox)
            .set({
              status: 'DEAD_LETTER',
              leaseTokenSha256: null,
              leaseExpiresAt: null,
              nextRunAt: null,
              deadLetteredAt: now,
              lastErrorCode: 'LEASE_EXHAUSTED',
              updatedAt: now,
            })
            .where(
              and(
                eq(meetingProcessingOutbox.id, event.id),
                eq(meetingProcessingOutbox.organizationId, event.organizationId),
                eq(meetingProcessingOutbox.status, event.status),
                eq(meetingProcessingOutbox.leaseGeneration, event.leaseGeneration),
                ...(event.status === 'LEASED'
                  ? [lte(meetingProcessingOutbox.leaseExpiresAt, sql`clock_timestamp()`)]
                  : []),
              ),
            );
          if ((deadLettered.rowCount ?? 0) !== 1) {
            throw new Error('Meeting processing dead-letter CAS lost');
          }
          const failedMeeting = await transitionActiveMeetingFailedForDeadLetter(tx, {
            organizationId: event.organizationId,
            meetingId: event.meetingId,
            processingGeneration: event.processingGeneration,
          });
          if (failedMeeting) failedMeetings.push(failedMeeting);
          this.logger.error(
            `meeting_processing_outbox_dead_lettered ${JSON.stringify(
              meetingProcessingDeadLetterMetadata(
                {
                  eventId: event.id,
                  organizationId: event.organizationId,
                  meetingId: event.meetingId,
                  processingGeneration: event.processingGeneration,
                  attemptCount: event.attemptCount,
                },
                'LEASE_EXHAUSTED',
              ),
            )}`,
          );
          continue;
        }

        const token = leaseToken();
        const nextLeaseGeneration = event.leaseGeneration + 1;
        const updated = await tx
          .update(meetingProcessingOutbox)
          .set({
            status: 'LEASED',
            attemptCount: event.attemptCount + 1,
            leaseGeneration: nextLeaseGeneration,
            leaseTokenSha256: leaseTokenHash(token),
            leaseExpiresAt: new Date(now.getTime() + leaseMs),
            nextRunAt: null,
            lastErrorCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(meetingProcessingOutbox.id, event.id),
              eq(meetingProcessingOutbox.organizationId, event.organizationId),
              eq(meetingProcessingOutbox.status, event.status),
              eq(meetingProcessingOutbox.leaseGeneration, event.leaseGeneration),
              ...(event.status === 'LEASED'
                ? [lte(meetingProcessingOutbox.leaseExpiresAt, sql`clock_timestamp()`)]
                : []),
            ),
          );
        if ((updated.rowCount ?? 0) !== 1) {
          throw new Error('Meeting processing lease CAS lost');
        }

        return {
          eventId: event.id,
          organizationId: event.organizationId,
          meetingId: event.meetingId,
          processingGeneration: event.processingGeneration,
          transcriptRevisionId: event.transcriptRevisionId,
          attemptCount: event.attemptCount + 1,
          maxAttempts: event.maxAttempts,
          leaseGeneration: nextLeaseGeneration,
          leaseToken: token,
        };
      }
    });
    for (const failedMeeting of failedMeetings) {
      this.notifyDeadLetterFailure(failedMeeting);
    }
    return claim;
  }

  async complete(claim: ClaimedMeetingProcessingEvent, now: Date): Promise<boolean> {
    const updated = await this.drizzle.db
      .update(meetingProcessingOutbox)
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
          eq(meetingProcessingOutbox.id, claim.eventId),
          eq(meetingProcessingOutbox.organizationId, claim.organizationId),
          eq(meetingProcessingOutbox.status, 'LEASED'),
          eq(meetingProcessingOutbox.leaseGeneration, claim.leaseGeneration),
          eq(meetingProcessingOutbox.leaseTokenSha256, leaseTokenHash(claim.leaseToken)),
        ),
      );
    return (updated.rowCount ?? 0) === 1;
  }

  async retryOrDeadLetter(
    claim: ClaimedMeetingProcessingEvent,
    retryAt: Date | null,
    now: Date,
  ): Promise<'RETRY_SCHEDULED' | 'DEAD_LETTERED' | 'STALE'> {
    const outcome = await this.drizzle.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(meetingProcessingOutbox)
        .where(
          and(
            eq(meetingProcessingOutbox.id, claim.eventId),
            eq(meetingProcessingOutbox.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !current ||
        current.status !== 'LEASED' ||
        current.leaseGeneration !== claim.leaseGeneration ||
        current.leaseTokenSha256 !== leaseTokenHash(claim.leaseToken)
      ) {
        return { result: 'STALE' as const, failedMeeting: null };
      }

      const terminal = retryAt === null || current.attemptCount >= current.maxAttempts;
      const updated = await tx
        .update(meetingProcessingOutbox)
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
                    : 'PROCESSING_FAILED',
                updatedAt: now,
              }
            : {
                status: 'PENDING',
                leaseTokenSha256: null,
                leaseExpiresAt: null,
                nextRunAt: retryAt,
                lastErrorCode: 'PROCESSING_FAILED',
                updatedAt: now,
              },
        )
        .where(
          and(
            eq(meetingProcessingOutbox.id, claim.eventId),
            eq(meetingProcessingOutbox.organizationId, claim.organizationId),
            eq(meetingProcessingOutbox.status, 'LEASED'),
            eq(meetingProcessingOutbox.leaseGeneration, claim.leaseGeneration),
            eq(meetingProcessingOutbox.leaseTokenSha256, leaseTokenHash(claim.leaseToken)),
            gt(meetingProcessingOutbox.leaseExpiresAt, sql`clock_timestamp()`),
          ),
        );
      if ((updated.rowCount ?? 0) !== 1) {
        return { result: 'STALE' as const, failedMeeting: null };
      }
      if (!terminal) {
        return { result: 'RETRY_SCHEDULED' as const, failedMeeting: null };
      }
      const failedMeeting = await transitionActiveMeetingFailedForDeadLetter(tx, {
        organizationId: claim.organizationId,
        meetingId: claim.meetingId,
        processingGeneration: claim.processingGeneration,
      });
      return { result: 'DEAD_LETTERED' as const, failedMeeting };
    });
    if (outcome.failedMeeting) this.notifyDeadLetterFailure(outcome.failedMeeting);
    return outcome.result;
  }

  private notifyDeadLetterFailure(failedMeeting: DeadLetterFailureTransition): void {
    if (!failedMeeting.createdBy || !this.websocket) return;
    this.websocket.emitMeetingStatusChanged(failedMeeting.createdBy, {
      meetingId: failedMeeting.meetingId,
      title: failedMeeting.title || 'Untitled Meeting',
      previousStatus: failedMeeting.previousStatus,
      newStatus: 'FAILED',
    });
  }
}

@Injectable()
export class MeetingProcessingOutboxWorker {
  private readonly logger = new Logger(MeetingProcessingOutboxWorker.name);
  private ticking = false;

  constructor(
    @Inject(MEETING_PROCESSING_OUTBOX)
    private readonly events: MeetingProcessingOutboxStore,
    private readonly inngest: InngestService,
    @Inject(MEETING_PROCESSING_WORKER_CONFIG)
    private readonly config: MeetingProcessingWorkerConfig,
  ) {}

  @Cron('*/15 * * * * *')
  async scheduledTick(): Promise<void> {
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
          await this.inngest.triggerMeetingProcessing({
            organizationId: claim.organizationId,
            meetingId: claim.meetingId,
            processingGeneration: claim.processingGeneration,
            reindexRevisionId: claim.transcriptRevisionId ?? undefined,
          });
          const completed = await this.events.complete(claim, new Date());
          if (!completed) {
            this.logger.warn(`Meeting processing delivery claim became stale for ${claim.eventId}`);
          }
        } catch {
          const retryAt =
            claim.attemptCount >= claim.maxAttempts
              ? null
              : new Date(
                  Date.now() +
                    this.config.retryBaseMs * Math.min(16, 2 ** (claim.attemptCount - 1)),
                );
          const result = await this.events.retryOrDeadLetter(claim, retryAt, new Date());
          if (result === 'DEAD_LETTERED') {
            this.logger.error(
              `meeting_processing_outbox_dead_lettered ${JSON.stringify(
                meetingProcessingDeadLetterMetadata(
                  claim,
                  claim.attemptCount >= claim.maxAttempts
                    ? 'LEASE_EXHAUSTED'
                    : 'PROCESSING_FAILED',
                ),
              )}`,
            );
          } else {
            this.logger.warn(`Meeting processing delivery failed for event ${claim.eventId}`);
          }
        }
      }
      return processed;
    } finally {
      this.ticking = false;
    }
  }
}
