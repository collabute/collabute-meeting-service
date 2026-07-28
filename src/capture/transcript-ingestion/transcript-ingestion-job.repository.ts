import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  calendarEvents,
  meetings,
  type Database,
  meetingCaptureArtifacts,
  meetingCaptureAttempts,
  meetingCaptureOwnerships,
  meetingCaptureSessions,
  meetingCaptureTranscriptIngestionJobs,
} from '../../database';
import { createId } from '../../database/schema/utils';
import type { TranscriptIngestionJobStore } from './transcript-ingestion.worker';

type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export type TranscriptIngestionJobErrorCode =
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_AUTH'
  | 'ARTIFACT_NOT_READY'
  | 'PAYLOAD_INVALID'
  | 'LEASE_EXHAUSTED'
  | 'INTERNAL_RETRYABLE'
  | 'INTERNAL_FATAL';

export interface ClaimedTranscriptIngestionJob {
  jobId: string;
  organizationId: string;
  sessionId: string;
  attemptId: string;
  artifactId: string;
  providerArtifactId: string;
  providerRecordingId: string;
  providerAttemptId: string;
  platform: 'GOOGLE_MEET' | 'ZOOM';
  meetingId: string;
  ownershipGeneration: number;
  jobLeaseGeneration: number;
  leaseToken: string;
}

function token(): string {
  return randomBytes(32).toString('base64url');
}

function tokenHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The only durable queue implementation. Every mutation carries the tenant,
 * job status, lease generation, and lease-token hash fence in its WHERE clause.
 */
@Injectable()
export class TranscriptIngestionJobRepository implements TranscriptIngestionJobStore {
  constructor(private readonly drizzle: DrizzleService) {}

  async enqueueAvailableArtifact(input: {
    organizationId: string;
    sessionId: string;
    attemptId: string;
    artifactId: string;
    providerRecordingId: string;
    now: Date;
  }): Promise<void> {
    await this.drizzle.db
      .insert(meetingCaptureTranscriptIngestionJobs)
      .values({
        id: createId(),
        organizationId: input.organizationId,
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        artifactId: input.artifactId,
        providerRecordingId: input.providerRecordingId,
        status: 'PENDING',
        nextRunAt: input.now,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing({
        target: [
          meetingCaptureTranscriptIngestionJobs.organizationId,
          meetingCaptureTranscriptIngestionJobs.artifactId,
        ],
      });
  }

  async claimDue(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedTranscriptIngestionJob | null> {
    if (
      !workerId.trim() ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1_000 ||
      leaseMs > 300_000
    ) {
      throw new Error('Transcript ingestion worker claim is invalid');
    }
    return this.drizzle.db.transaction(async (tx) => {
      // A crashed worker cannot strand a row forever. Exhausted recoveries are
      // terminalised before selecting a candidate, so no caller can re-lease it.
      await tx
        .update(meetingCaptureTranscriptIngestionJobs)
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
            eq(meetingCaptureTranscriptIngestionJobs.status, 'LEASED'),
            // Recovery is a database-time decision. A worker with a clock
            // ahead of Postgres must never terminalise a live owner.
            lte(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`),
            eq(
              meetingCaptureTranscriptIngestionJobs.attemptCount,
              meetingCaptureTranscriptIngestionJobs.maxAttempts,
            ),
          ),
        );
      await this.terminalizeDeadLetteredMeetingsInTransaction(tx, now);
      const [job] = await tx
        .select()
        .from(meetingCaptureTranscriptIngestionJobs)
        .where(
          and(
            or(
              and(
                eq(meetingCaptureTranscriptIngestionJobs.status, 'PENDING'),
                lte(meetingCaptureTranscriptIngestionJobs.nextRunAt, now),
              ),
              and(
                eq(meetingCaptureTranscriptIngestionJobs.status, 'LEASED'),
                // Do not let an app-clock-skewed worker reclaim an active
                // lease. The lease itself is fenced against Postgres time.
                lte(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`),
              ),
              and(
                // Older BOT sessions created before the canonical meeting
                // link existed were terminalised as PAYLOAD_INVALID with no
                // execution attempt. Reclaim only that narrowly-identifiable
                // state; malformed provider payloads remain dead-lettered.
                eq(meetingCaptureTranscriptIngestionJobs.status, 'DEAD_LETTER'),
                eq(meetingCaptureTranscriptIngestionJobs.lastErrorCode, 'PAYLOAD_INVALID'),
                sql`exists (
                  select 1 from ${meetingCaptureSessions} recovery_session
                  where recovery_session.id = ${meetingCaptureTranscriptIngestionJobs.sessionId}
                    and recovery_session.organization_id = ${meetingCaptureTranscriptIngestionJobs.organizationId}
                    and recovery_session.meeting_id is null
                )`,
              ),
            ),
          ),
        )
        .orderBy(
          asc(meetingCaptureTranscriptIngestionJobs.nextRunAt),
          asc(meetingCaptureTranscriptIngestionJobs.createdAt),
        )
        .limit(1)
        .for('update', { skipLocked: true });
      if (!job || job.attemptCount >= job.maxAttempts) return null;

      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, job.sessionId),
            eq(meetingCaptureSessions.organizationId, job.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, job.attemptId),
            eq(meetingCaptureAttempts.organizationId, job.organizationId),
            eq(meetingCaptureAttempts.sessionId, job.sessionId),
          ),
        )
        .limit(1)
        .for('update');
      const [artifact] = await tx
        .select()
        .from(meetingCaptureArtifacts)
        .where(
          and(
            eq(meetingCaptureArtifacts.id, job.artifactId),
            eq(meetingCaptureArtifacts.organizationId, job.organizationId),
            eq(meetingCaptureArtifacts.status, 'AVAILABLE'),
          ),
        )
        .limit(1)
        .for('update');
      const [ownership] = session?.occurrenceId
        ? await tx
            .select()
            .from(meetingCaptureOwnerships)
            .where(
              and(
                eq(meetingCaptureOwnerships.organizationId, job.organizationId),
                eq(meetingCaptureOwnerships.occurrenceId, session.occurrenceId),
              ),
            )
            .limit(1)
            .for('update')
        : [];
      const meetingId =
        session && !session.meetingId && session.occurrenceId
          ? await this.ensureCanonicalMeetingInTransaction(tx, {
              session,
              organizationId: job.organizationId,
              occurrenceId: session.occurrenceId,
              now,
            })
          : (session?.meetingId ?? null);
      if (
        !meetingId ||
        !attempt?.providerAttemptId ||
        !artifact ||
        artifact.type !== 'TRANSCRIPT' ||
        artifact.provider !== 'recall' ||
        artifact.providerRecordingId !== job.providerRecordingId ||
        !ownership ||
        ownership.ownerMode !== 'BOT' ||
        !['ACTIVE', 'RELEASING', 'COMPLETED'].includes(ownership.state)
      ) {
        await this.deadLetterInTransaction(tx, job, now, 'PAYLOAD_INVALID');
        return null;
      }
      const leaseToken = token();
      const leaseGeneration = job.leaseGeneration + 1;
      const updated = await tx
        .update(meetingCaptureTranscriptIngestionJobs)
        .set({
          status: 'LEASED',
          attemptCount: job.attemptCount + 1,
          leaseGeneration,
          leaseTokenSha256: tokenHash(leaseToken),
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          nextRunAt: null,
          // A narrowly-scoped legacy recovery may transition a terminal
          // PAYLOAD_INVALID row back to LEASED after its missing meeting link
          // has been repaired. Clear the terminal marker as required by the
          // durable queue state machine.
          deadLetteredAt: null,
          lastErrorCode: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureTranscriptIngestionJobs.id, job.id),
            eq(meetingCaptureTranscriptIngestionJobs.organizationId, job.organizationId),
            eq(meetingCaptureTranscriptIngestionJobs.status, job.status),
            eq(meetingCaptureTranscriptIngestionJobs.leaseGeneration, job.leaseGeneration),
            // The row is locked above, but retain the database-clock expiry
            // fence at the CAS boundary as well. This makes recovery safe if
            // the candidate read or transaction behaviour ever changes.
            ...(job.status === 'LEASED'
              ? [lte(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`)]
              : []),
          ),
        );
      if ((updated.rowCount ?? 0) !== 1) throw new Error('Transcript ingestion lease CAS was lost');
      return {
        jobId: job.id,
        organizationId: job.organizationId,
        sessionId: job.sessionId,
        attemptId: job.attemptId,
        artifactId: job.artifactId,
        providerArtifactId: artifact.providerArtifactId,
        providerRecordingId: job.providerRecordingId,
        providerAttemptId: attempt.providerAttemptId,
        platform: session.platform,
        meetingId,
        ownershipGeneration: ownership.generation,
        jobLeaseGeneration: leaseGeneration,
        leaseToken,
      };
    });
  }

  /**
   * Transcript jobs can become terminal while recovering an expired final
   * lease, before a worker owns a claim. Repair those public meetings on every
   * queue tick so a missed worker callback or an older deployment can never
   * strand an already-dead-lettered capture in SCHEDULED/PROCESSING.
   */
  private async terminalizeDeadLetteredMeetingsInTransaction(
    tx: DatabaseTransaction,
    now: Date,
  ): Promise<void> {
    await tx
      .update(meetings)
      .set({
        status: 'FAILED',
        actualEnd: sql`coalesce(${meetings.actualEnd}, ${now})`,
        updatedAt: now,
      })
      .where(
        and(
          inArray(meetings.status, ['SCHEDULED', 'IN_PROGRESS', 'PROCESSING']),
          sql`exists (
            select 1
            from ${meetingCaptureSessions} failed_session
            join ${meetingCaptureTranscriptIngestionJobs} failed_job
              on failed_job.session_id = failed_session.id
             and failed_job.organization_id = failed_session.organization_id
            where failed_session.meeting_id = ${meetings.id}
              and failed_session.organization_id = ${meetings.organizationId}
              and failed_job.status = 'DEAD_LETTER'
          )`,
        ),
      );
  }

  /**
   * Defense in depth for captures persisted before BOT reservation created a
   * canonical meeting. This is also the bounded recovery mechanism for their
   * transcript jobs: only a session with an occurrence but no meeting enters
   * this branch.
   */
  private async ensureCanonicalMeetingInTransaction(
    tx: DatabaseTransaction,
    input: {
      session: typeof meetingCaptureSessions.$inferSelect;
      organizationId: string;
      occurrenceId: string;
      now: Date;
    },
  ): Promise<string> {
    const [calendarEvent] = input.session.calendarEventId
      ? await tx
          .select({
            id: calendarEvents.id,
            title: calendarEvents.title,
            startTime: calendarEvents.startTime,
            endTime: calendarEvents.endTime,
          })
          .from(calendarEvents)
          .where(
            and(
              eq(calendarEvents.id, input.session.calendarEventId),
              eq(calendarEvents.organizationId, input.organizationId),
            ),
          )
          .limit(1)
          .for('update')
      : [];
    await tx
      .insert(meetings)
      .values({
        id: createId(),
        organizationId: input.organizationId,
        createdBy: input.session.createdBy,
        title:
          calendarEvent?.title.trim() ||
          (input.session.platform === 'GOOGLE_MEET' ? 'Google Meet' : 'Zoom Meeting'),
        source: input.session.platform,
        externalId: calendarEvent?.id,
        meetingUrl: input.session.meetingUrl,
        scheduledStart: calendarEvent?.startTime ?? input.session.scheduledJoinAt,
        scheduledEnd: calendarEvent?.endTime ?? null,
        captureOccurrenceId: input.occurrenceId,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing();
    const [meeting] = await tx
      .select({ id: meetings.id, captureOccurrenceId: meetings.captureOccurrenceId })
      .from(meetings)
      .where(
        and(
          eq(meetings.organizationId, input.organizationId),
          calendarEvent
            ? or(
                eq(meetings.captureOccurrenceId, input.occurrenceId),
                eq(meetings.externalId, calendarEvent.id),
              )
            : eq(meetings.captureOccurrenceId, input.occurrenceId),
        ),
      )
      .limit(1)
      .for('update');
    if (
      !meeting ||
      (meeting.captureOccurrenceId && meeting.captureOccurrenceId !== input.occurrenceId)
    ) {
      throw new Error('Transcript ingestion meeting link was not created');
    }
    await tx
      .update(meetings)
      .set({
        captureOccurrenceId: input.occurrenceId,
        meetingUrl: input.session.meetingUrl,
        scheduledStart: calendarEvent?.startTime ?? input.session.scheduledJoinAt,
        scheduledEnd: calendarEvent?.endTime ?? null,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(meetings.id, meeting.id),
          eq(meetings.organizationId, input.organizationId),
          or(
            isNull(meetings.captureOccurrenceId),
            eq(meetings.captureOccurrenceId, input.occurrenceId),
          ),
        ),
      );
    const [linked] = await tx
      .update(meetingCaptureSessions)
      .set({ meetingId: meeting.id, updatedAt: input.now })
      .where(
        and(
          eq(meetingCaptureSessions.id, input.session.id),
          eq(meetingCaptureSessions.organizationId, input.organizationId),
          sql`${meetingCaptureSessions.meetingId} is null`,
          eq(meetingCaptureSessions.occurrenceId, input.occurrenceId),
        ),
      )
      .returning({ meetingId: meetingCaptureSessions.meetingId });
    if (!linked?.meetingId) throw new Error('Transcript ingestion meeting link CAS lost');
    return linked.meetingId;
  }

  async complete(claim: ClaimedTranscriptIngestionJob, now: Date): Promise<boolean> {
    const updated = await this.drizzle.db
      .update(meetingCaptureTranscriptIngestionJobs)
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
          eq(meetingCaptureTranscriptIngestionJobs.id, claim.jobId),
          eq(meetingCaptureTranscriptIngestionJobs.organizationId, claim.organizationId),
          eq(meetingCaptureTranscriptIngestionJobs.status, 'LEASED'),
          eq(meetingCaptureTranscriptIngestionJobs.leaseGeneration, claim.jobLeaseGeneration),
          eq(meetingCaptureTranscriptIngestionJobs.leaseTokenSha256, tokenHash(claim.leaseToken)),
          gt(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`),
        ),
      );
    return (updated.rowCount ?? 0) === 1;
  }

  /**
   * A long, bounded download must continuously prove it still owns the same
   * lease. Never resurrect an already-expired lease: another worker may have
   * legitimately recovered it by then.
   */
  async renewLease(
    claim: ClaimedTranscriptIngestionJob,
    now: Date,
    leaseMs: number,
    deadlineAt = new Date(now.getTime() + leaseMs),
  ): Promise<boolean> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) {
      throw new Error('Transcript ingestion lease renewal is invalid');
    }
    if (deadlineAt.getTime() <= now.getTime()) return false;
    const updated = await this.drizzle.db
      .update(meetingCaptureTranscriptIngestionJobs)
      .set({
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        updatedAt: now,
      })
      .where(
        and(
          eq(meetingCaptureTranscriptIngestionJobs.id, claim.jobId),
          eq(meetingCaptureTranscriptIngestionJobs.organizationId, claim.organizationId),
          eq(meetingCaptureTranscriptIngestionJobs.status, 'LEASED'),
          eq(meetingCaptureTranscriptIngestionJobs.leaseGeneration, claim.jobLeaseGeneration),
          eq(meetingCaptureTranscriptIngestionJobs.leaseTokenSha256, tokenHash(claim.leaseToken)),
          // A renewal that reaches Postgres after the worker deadline must
          // fail, even if the local timer fired while the query was in flight.
          gt(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`),
          lt(sql`clock_timestamp()`, deadlineAt),
        ),
      );
    return (updated.rowCount ?? 0) === 1;
  }

  async retryOrDeadLetter(
    claim: ClaimedTranscriptIngestionJob,
    errorCode: TranscriptIngestionJobErrorCode,
    retryAt: Date | null,
    now: Date,
  ): Promise<boolean> {
    return this.drizzle.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(meetingCaptureTranscriptIngestionJobs)
        .where(
          and(
            eq(meetingCaptureTranscriptIngestionJobs.id, claim.jobId),
            eq(meetingCaptureTranscriptIngestionJobs.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !current ||
        current.status !== 'LEASED' ||
        current.leaseGeneration !== claim.jobLeaseGeneration ||
        current.leaseTokenSha256 !== tokenHash(claim.leaseToken)
      )
        return false;
      const terminal = retryAt === null || current.attemptCount >= current.maxAttempts;
      const updated = await tx
        .update(meetingCaptureTranscriptIngestionJobs)
        .set(
          terminal
            ? {
                status: 'DEAD_LETTER',
                leaseTokenSha256: null,
                leaseExpiresAt: null,
                nextRunAt: null,
                deadLetteredAt: now,
                lastErrorCode:
                  current.attemptCount >= current.maxAttempts ? 'LEASE_EXHAUSTED' : errorCode,
                updatedAt: now,
              }
            : {
                status: 'PENDING',
                leaseTokenSha256: null,
                leaseExpiresAt: null,
                nextRunAt: retryAt,
                lastErrorCode: errorCode,
                updatedAt: now,
              },
        )
        .where(
          and(
            eq(meetingCaptureTranscriptIngestionJobs.id, claim.jobId),
            eq(meetingCaptureTranscriptIngestionJobs.organizationId, claim.organizationId),
            eq(meetingCaptureTranscriptIngestionJobs.status, 'LEASED'),
            eq(meetingCaptureTranscriptIngestionJobs.leaseGeneration, claim.jobLeaseGeneration),
            eq(meetingCaptureTranscriptIngestionJobs.leaseTokenSha256, tokenHash(claim.leaseToken)),
            gt(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`),
          ),
        );
      if ((updated.rowCount ?? 0) !== 1) return false;
      if (terminal) {
        const [session] = await tx
          .select({
            endedAt: meetingCaptureSessions.endedAt,
          })
          .from(meetingCaptureSessions)
          .where(
            and(
              eq(meetingCaptureSessions.id, claim.sessionId),
              eq(meetingCaptureSessions.organizationId, claim.organizationId),
            ),
          )
          .limit(1);
        // A terminal transcript failure must also terminalise the public
        // meeting. Otherwise the capture is finished while the dashboard
        // remains indefinitely SCHEDULED/PROCESSING with an empty detail page.
        await tx
          .update(meetings)
          .set({
            status: 'FAILED',
            actualEnd: session?.endedAt ?? now,
            updatedAt: now,
          })
          .where(
            and(
              eq(meetings.id, claim.meetingId),
              eq(meetings.organizationId, claim.organizationId),
              inArray(meetings.status, ['SCHEDULED', 'IN_PROGRESS', 'PROCESSING']),
            ),
          );
      }
      return true;
    });
  }

  private async deadLetterInTransaction(
    tx: DatabaseTransaction,
    job: typeof meetingCaptureTranscriptIngestionJobs.$inferSelect,
    now: Date,
    errorCode: TranscriptIngestionJobErrorCode,
  ): Promise<void> {
    await tx
      .update(meetingCaptureTranscriptIngestionJobs)
      .set({
        status: 'DEAD_LETTER',
        nextRunAt: null,
        leaseTokenSha256: null,
        leaseExpiresAt: null,
        deadLetteredAt: now,
        lastErrorCode: errorCode,
        updatedAt: now,
      })
      .where(
        and(
          eq(meetingCaptureTranscriptIngestionJobs.id, job.id),
          eq(meetingCaptureTranscriptIngestionJobs.organizationId, job.organizationId),
          eq(meetingCaptureTranscriptIngestionJobs.status, job.status),
          eq(meetingCaptureTranscriptIngestionJobs.leaseGeneration, job.leaseGeneration),
          // This path validates a candidate before it is leased. If that
          // candidate was recovered from a crashed worker, it may terminalise
          // only after the old lease has expired; it can never clobber an
          // active owner.
          ...(job.status === 'LEASED'
            ? [lte(meetingCaptureTranscriptIngestionJobs.leaseExpiresAt, sql`clock_timestamp()`)]
            : []),
        ),
      );
  }
}
