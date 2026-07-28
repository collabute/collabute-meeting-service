import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, desc, eq, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import {
  calendarEvents,
  createId,
  meetingCaptureArtifacts,
  meetingCaptureAttempts,
  meetingCaptureSessions,
  meetingCaptureTranscriptIngestionJobs,
} from '../../database/schema';
import type {
  CaptureArtifactSnapshot,
  CaptureAttemptSnapshot,
  CaptureAttemptStatus,
  CaptureSessionStatus,
} from '../contracts/capture.types';
import type {
  CaptureDispatchClaim,
  BotDispatchFence,
  CaptureReconcileAttempt,
  CaptureSchedulerStore,
  CaptureSessionPlan,
} from './capture-scheduler.types';
import type { CaptureAttemptLookupOutcome } from '../provider/meeting-capture-provider';
import { reduceCaptureProviderEvent } from '../state/capture-state.reducer';
import { BOT_TERMINALIZER, type BotTerminalizer } from '../bot-execution/bot-terminalizer.types';
import { requiresProviderCancellation } from './capture-cancellation';
import { resolveRetryScheduledJoinAt } from './capture-retry';
import { RECONCILABLE_CAPTURE_SESSION_STATUSES } from '../reconciliation/capture-reconciliation-policy';

const ACTIVE_ATTEMPTS: CaptureAttemptStatus[] = [
  'CREATED',
  'JOINING',
  'WAITING_ROOM',
  'IN_CALL_NOT_RECORDING',
  'RECORDING_PERMISSION_ALLOWED',
  'RECORDING',
  'CALL_ENDED',
  'UNKNOWN',
];
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function activeAttempt(status: CaptureAttemptStatus): boolean {
  return ACTIVE_ATTEMPTS.includes(status);
}

@Injectable()
export class CaptureSchedulerRepository implements CaptureSchedulerStore {
  constructor(
    private readonly drizzle: DrizzleService,
    @Optional() @Inject(BOT_TERMINALIZER) private readonly botTerminalizer?: BotTerminalizer,
  ) {}

  async planSession(input: Omit<CaptureSessionPlan, 'sessionId'>): Promise<{
    sessionId: string;
    action: 'created' | 'unchanged' | 'rescheduled';
    replacedProviderAttemptId?: string;
    replacedAttemptWasActive?: boolean;
    replacementPending?: boolean;
  }> {
    return this.drizzle.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.organizationId, input.organizationId),
            eq(meetingCaptureSessions.calendarEventId, input.calendarEventId),
          ),
        )
        .limit(1)
        .for('update');

      if (!existing) {
        const sessionId = createId();
        await tx.insert(meetingCaptureSessions).values({
          id: sessionId,
          organizationId: input.organizationId,
          createdBy: input.userId,
          policyId: input.policyId,
          consentReceiptId: input.consentReceiptId,
          calendarEventId: input.calendarEventId,
          policyModeSnapshot: input.policyMode,
          policySnapshot: {
            scope: input.policyScope,
            version: input.policyVersion,
            mode: input.policyMode,
            provider: input.provider,
            botDisplayName: input.botDisplayName,
            captureVideo: input.captureVideo,
            retentionHours: input.retentionHours,
            joinLeadSeconds: Math.max(
              0,
              Math.round((input.eventStartTime.getTime() - input.scheduledJoinAt.getTime()) / 1000),
            ),
            consentVersion: input.consentVersion,
          },
          consentSnapshot: {
            action: 'GRANTED',
            disclosureVersion: input.consentVersion,
            disclosureSha256: input.consentDisclosureSha256,
            occurredAt: input.consentOccurredAt,
          },
          consentActionSnapshot: 'GRANTED',
          consentDisclosureVersion: input.consentVersion,
          consentDisclosureSha256: input.consentDisclosureSha256,
          platform: input.platform,
          provider: input.provider,
          source: 'CALENDAR',
          status: 'REQUESTED',
          meetingUrl: input.meetingUrl,
          meetingUrlSha256: sha256(input.meetingUrl),
          idempotencyKey: sha256(`${input.organizationId}:calendar:${input.calendarEventId}`),
          scheduledJoinAt: input.scheduledJoinAt,
        });
        return { sessionId, action: 'created' };
      }

      const unchanged =
        existing.meetingUrl === input.meetingUrl &&
        existing.scheduledJoinAt?.getTime() === input.scheduledJoinAt.getTime() &&
        existing.policyId === input.policyId &&
        !['CANCELLED', 'FAILED'].includes(existing.status);
      if (unchanged) return { sessionId: existing.id, action: 'unchanged' };

      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(eq(meetingCaptureAttempts.sessionId, existing.id))
        .orderBy(desc(meetingCaptureAttempts.attemptNumber))
        .limit(1)
        .for('update');

      const lookupOnly =
        Boolean(
          attempt &&
          !attempt.providerAttemptId &&
          ['CREATED', 'UNKNOWN'].includes(attempt.status) &&
          existing.status === 'DISPATCHING',
        ) || attempt?.failureReason === 'provider_lookup_ambiguous_manual_resolution';
      if (lookupOnly) {
        await tx
          .update(meetingCaptureSessions)
          .set({
            policyId: input.policyId,
            consentReceiptId: input.consentReceiptId,
            platform: input.platform,
            provider: input.provider,
            meetingUrl: input.meetingUrl,
            meetingUrlSha256: sha256(input.meetingUrl),
            scheduledJoinAt: input.scheduledJoinAt,
            version: sql`${meetingCaptureSessions.version} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(meetingCaptureSessions.id, existing.id),
              eq(meetingCaptureSessions.organizationId, input.organizationId),
            ),
          );
        return { sessionId: existing.id, action: 'rescheduled' };
      }

      if (attempt && activeAttempt(attempt.status as CaptureAttemptStatus)) {
        await tx
          .update(meetingCaptureAttempts)
          .set({
            status: 'FAILED',
            rawStatusCode: 'replaced_after_calendar_change',
            failureReason: 'calendar_event_rescheduled',
            failedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(meetingCaptureAttempts.id, attempt.id));
      }

      await tx
        .update(meetingCaptureSessions)
        .set({
          policyId: input.policyId,
          consentReceiptId: input.consentReceiptId,
          policyModeSnapshot: input.policyMode,
          policySnapshot: {
            scope: input.policyScope,
            version: input.policyVersion,
            mode: input.policyMode,
            provider: input.provider,
            botDisplayName: input.botDisplayName,
            captureVideo: input.captureVideo,
            retentionHours: input.retentionHours,
            joinLeadSeconds: Math.max(
              0,
              Math.round((input.eventStartTime.getTime() - input.scheduledJoinAt.getTime()) / 1000),
            ),
            consentVersion: input.consentVersion,
          },
          consentSnapshot: {
            action: 'GRANTED',
            disclosureVersion: input.consentVersion,
            disclosureSha256: input.consentDisclosureSha256,
            occurredAt: input.consentOccurredAt,
          },
          consentActionSnapshot: 'GRANTED',
          consentDisclosureVersion: input.consentVersion,
          consentDisclosureSha256: input.consentDisclosureSha256,
          platform: input.platform,
          provider: input.provider,
          status: attempt?.providerAttemptId ? 'CANCEL_REQUESTED' : 'REQUESTED',
          meetingUrl: input.meetingUrl,
          meetingUrlSha256: sha256(input.meetingUrl),
          scheduledJoinAt: input.scheduledJoinAt,
          cancelledAt: null,
          lastError: null,
          version: sql`${meetingCaptureSessions.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(meetingCaptureSessions.id, existing.id));

      return {
        sessionId: existing.id,
        action: 'rescheduled',
        ...(attempt?.providerAttemptId
          ? { replacedProviderAttemptId: attempt.providerAttemptId }
          : {}),
        ...(attempt
          ? {
              replacedAttemptWasActive: [
                'JOINING',
                'WAITING_ROOM',
                'IN_CALL_NOT_RECORDING',
                'RECORDING_PERMISSION_ALLOWED',
                'RECORDING',
              ].includes(attempt.status),
            }
          : {}),
        ...(attempt?.providerAttemptId ? { replacementPending: true } : {}),
      };
    });
  }

  async cancelForCalendarEvent(
    organizationId: string,
    calendarEventId: string,
    materialChangeVersion: number,
    now: Date,
  ) {
    return this.drizzle.db.transaction(async (tx) => {
      const [event] = await tx
        .select({
          materialChangeVersion: calendarEvents.materialChangeVersion,
          eventStatus: calendarEvents.eventStatus,
          isDismissed: calendarEvents.isDismissed,
        })
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.id, calendarEventId),
            eq(calendarEvents.organizationId, organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !event ||
        event.materialChangeVersion !== materialChangeVersion ||
        event.eventStatus?.trim().toLowerCase() !== 'cancelled' ||
        !event.isDismissed
      ) {
        return { active: false };
      }
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.organizationId, organizationId),
            eq(meetingCaptureSessions.calendarEventId, calendarEventId),
          ),
        )
        .limit(1)
        .for('update');
      if (!session || ['CANCELLED', 'COMPLETED', 'FAILED'].includes(session.status)) {
        return { active: false };
      }
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(eq(meetingCaptureAttempts.sessionId, session.id))
        .orderBy(desc(meetingCaptureAttempts.attemptNumber))
        .limit(1)
        .for('update');
      const isActive = Boolean(
        attempt &&
        [
          'JOINING',
          'WAITING_ROOM',
          'IN_CALL_NOT_RECORDING',
          'RECORDING_PERMISSION_ALLOWED',
          'RECORDING',
        ].includes(attempt.status),
      );
      const providerCancellationNeeded = requiresProviderCancellation(
        attempt?.providerAttemptId,
        attempt?.status as CaptureAttemptStatus | undefined,
      );
      await tx
        .update(meetingCaptureSessions)
        .set({
          status: providerCancellationNeeded ? 'CANCEL_REQUESTED' : 'CANCELLED',
          cancelledAt: now,
          version: sql`${meetingCaptureSessions.version} + 1`,
          updatedAt: now,
        })
        .where(eq(meetingCaptureSessions.id, session.id));
      return {
        sessionId: session.id,
        ...(providerCancellationNeeded && attempt?.providerAttemptId
          ? { providerAttemptId: attempt.providerAttemptId }
          : {}),
        active: isActive,
      };
    });
  }

  async cancelForSession(organizationId: string, sessionId: string, now: Date) {
    return this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, sessionId),
            eq(meetingCaptureSessions.organizationId, organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!session || ['CANCELLED', 'COMPLETED'].includes(session.status)) {
        return { active: false };
      }
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.sessionId, sessionId),
            eq(meetingCaptureAttempts.organizationId, organizationId),
          ),
        )
        .orderBy(desc(meetingCaptureAttempts.attemptNumber))
        .limit(1)
        .for('update');
      const active = Boolean(attempt && activeAttempt(attempt.status as CaptureAttemptStatus));
      const providerCancellationNeeded = requiresProviderCancellation(
        attempt?.providerAttemptId,
        attempt?.status as CaptureAttemptStatus | undefined,
      );
      await tx
        .update(meetingCaptureSessions)
        .set({
          status: providerCancellationNeeded ? 'CANCEL_REQUESTED' : 'CANCELLED',
          cancelledAt: now,
          version: sql`${meetingCaptureSessions.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureSessions.id, sessionId),
            eq(meetingCaptureSessions.organizationId, organizationId),
          ),
        );
      return {
        ...(providerCancellationNeeded && attempt?.providerAttemptId
          ? { providerAttemptId: attempt.providerAttemptId }
          : {}),
        active,
      };
    });
  }

  async claimDueSession(
    sessionId: string,
    now: Date,
    bot?: BotDispatchFence,
  ): Promise<CaptureDispatchClaim | null> {
    // Defense in depth for callers that bypass CaptureSchedulerService. A
    // provider attempt is valid only when the authority-backed BOT_EXECUTION
    // command supplied an immutable ownership fence.
    if (
      !bot ||
      !bot.authorityId.trim() ||
      !bot.occurrenceId.trim() ||
      !Number.isSafeInteger(bot.generation) ||
      bot.generation <= 0
    ) {
      return null;
    }
    return this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(eq(meetingCaptureSessions.id, sessionId))
        .limit(1)
        .for('update', { skipLocked: true });
      if (
        !session ||
        session.status !== 'REQUESTED' ||
        !session.scheduledJoinAt ||
        session.scheduledJoinAt.getTime() > now.getTime() + 24 * 60 * 60 * 1000
      ) {
        return null;
      }
      const attempts = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(eq(meetingCaptureAttempts.sessionId, session.id))
        .orderBy(desc(meetingCaptureAttempts.attemptNumber));
      if (attempts.some((attempt) => activeAttempt(attempt.status as CaptureAttemptStatus))) {
        return null;
      }
      if (
        attempts.some(
          (attempt) =>
            !attempt.providerAttemptId &&
            (['CREATED', 'UNKNOWN'].includes(attempt.status) ||
              attempt.failureReason === 'provider_lookup_ambiguous_manual_resolution'),
        )
      ) {
        return null;
      }
      const [calendarEvent] = session.calendarEventId
        ? await tx
            .select({ materialChangeVersion: calendarEvents.materialChangeVersion })
            .from(calendarEvents)
            .where(
              and(
                eq(calendarEvents.id, session.calendarEventId),
                eq(calendarEvents.organizationId, session.organizationId),
              ),
            )
            .limit(1)
            .for('update')
        : [];
      if (session.calendarEventId && !calendarEvent) return null;
      const attemptNumber = (attempts[0]?.attemptNumber ?? 0) + 1;
      const attemptId = createId();
      const attemptIdempotencyKey = sha256(
        `${session.organizationId}:${session.id}:${attemptNumber}`,
      );
      await tx.insert(meetingCaptureAttempts).values({
        id: attemptId,
        organizationId: session.organizationId,
        sessionId: session.id,
        provider: session.provider,
        ...(bot
          ? {
              botAuthorityId: bot.authorityId,
              botOccurrenceId: bot.occurrenceId,
              botOwnershipGeneration: bot.generation,
            }
          : {}),
        idempotencyKey: attemptIdempotencyKey,
        attemptNumber,
        status: 'CREATED',
        rawStatusCode: 'local_dispatch_claimed',
        providerMetadata: {
          local_capture_id: attemptId,
          _dispatch_session_version: String(session.version),
          _material_change_version: String(calendarEvent?.materialChangeVersion ?? 0),
          ...(bot
            ? {
                capture_mode: 'BOT',
                capture_occurrence_id: bot.occurrenceId,
                capture_ownership_generation: String(bot.generation),
              }
            : {}),
        },
        joinAt: session.scheduledJoinAt,
      });
      await tx
        .update(meetingCaptureSessions)
        .set({ status: 'DISPATCHING', updatedAt: now })
        .where(eq(meetingCaptureSessions.id, session.id));
      const snapshot = session.policySnapshot;
      return {
        sessionId: session.id,
        attemptId,
        attemptNumber,
        attemptIdempotencyKey,
        organizationId: session.organizationId,
        calendarEventId: session.calendarEventId!,
        userId: session.createdBy!,
        meetingUrl: session.meetingUrl,
        platform: session.platform,
        scheduledJoinAt: session.scheduledJoinAt,
        eventStartTime: session.scheduledJoinAt,
        eventEndTime: session.scheduledJoinAt,
        materialChangeVersion: calendarEvent?.materialChangeVersion ?? 0,
        sessionVersion: session.version,
        ...(bot ? { botFence: bot } : {}),
        provider: session.provider,
        botDisplayName: snapshot.botDisplayName,
        captureVideo: snapshot.captureVideo,
        retentionHours: snapshot.retentionHours,
        policyId: session.policyId!,
        policyScope: snapshot.scope,
        policyVersion: snapshot.version,
        consentReceiptId: session.consentReceiptId!,
        policyMode: session.policyModeSnapshot,
        consentVersion: session.consentDisclosureVersion!,
        consentDisclosureSha256: session.consentDisclosureSha256!,
        consentOccurredAt: session.consentSnapshot?.occurredAt ?? session.requestedAt.toISOString(),
      };
    });
  }

  async confirmProviderCancellation(
    sessionId: string,
    replacement: boolean,
    now: Date,
    expected?: { attemptId: string; providerAttemptId: string },
  ): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(eq(meetingCaptureSessions.id, sessionId))
        .limit(1)
        .for('update');
      if (
        !session ||
        (replacement && session.status !== 'CANCEL_REQUESTED') ||
        (!replacement && !['CANCEL_REQUESTED', 'CANCELLED'].includes(session.status))
      )
        return;
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.sessionId, sessionId),
            eq(meetingCaptureAttempts.organizationId, session.organizationId),
            ...(expected
              ? [
                  eq(meetingCaptureAttempts.id, expected.attemptId),
                  eq(meetingCaptureAttempts.providerAttemptId, expected.providerAttemptId),
                ]
              : []),
          ),
        )
        .orderBy(desc(meetingCaptureAttempts.attemptNumber))
        .limit(1)
        .for('update');
      if (attempt) {
        const active = activeAttempt(attempt.status as CaptureAttemptStatus);
        await tx
          .update(meetingCaptureAttempts)
          .set({
            ...(active
              ? {
                  status: 'FAILED' as const,
                  rawStatusCode: replacement
                    ? 'provider_cancelled_for_replacement'
                    : 'provider_cancelled',
                  failureReason: replacement ? 'calendar_material_changed' : 'capture_cancelled',
                  failedAt: now,
                }
              : {}),
            providerMetadata: Object.fromEntries(
              Object.entries(attempt.providerMetadata ?? {}).filter(
                ([key]) => key !== '_compensation_pending',
              ),
            ),
            updatedAt: now,
          })
          .where(
            and(
              eq(meetingCaptureAttempts.id, attempt.id),
              eq(meetingCaptureAttempts.organizationId, session.organizationId),
              ...(expected
                ? [eq(meetingCaptureAttempts.providerAttemptId, expected.providerAttemptId)]
                : []),
            ),
          );
      }
      if (session.status === 'CANCEL_REQUESTED') {
        await tx
          .update(meetingCaptureSessions)
          .set({
            status: replacement ? 'REQUESTED' : 'CANCELLED',
            cancelledAt: replacement ? null : now,
            version: sql`${meetingCaptureSessions.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(meetingCaptureSessions.id, sessionId),
              eq(meetingCaptureSessions.organizationId, session.organizationId),
              eq(meetingCaptureSessions.status, 'CANCEL_REQUESTED'),
            ),
          );
      }
    });
  }

  async releaseStaleDispatch(claim: CaptureDispatchClaim, now: Date): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, claim.sessionId),
            eq(meetingCaptureSessions.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!session || session.status !== 'DISPATCHING') return;
      const updatedAttempt = await tx
        .update(meetingCaptureAttempts)
        .set({
          status: 'FAILED',
          rawStatusCode: 'stale_create_compensated',
          failureReason: 'stale_create_compensated',
          failedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureAttempts.id, claim.attemptId),
            eq(meetingCaptureAttempts.sessionId, claim.sessionId),
            eq(meetingCaptureAttempts.organizationId, claim.organizationId),
            eq(meetingCaptureAttempts.status, 'CREATED'),
            sql`${meetingCaptureAttempts.providerAttemptId} is null`,
          ),
        );
      if ((updatedAttempt.rowCount ?? 0) !== 1) return;
      await tx
        .update(meetingCaptureSessions)
        .set({ status: 'REQUESTED', source: 'RETRY', updatedAt: now })
        .where(
          and(
            eq(meetingCaptureSessions.id, claim.sessionId),
            eq(meetingCaptureSessions.organizationId, claim.organizationId),
            eq(meetingCaptureSessions.status, 'DISPATCHING'),
          ),
        );
    });
  }

  async prepareRetry(organizationId: string, sessionId: string, now: Date, rejoin: boolean) {
    return this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, sessionId),
            eq(meetingCaptureSessions.organizationId, organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!session || (!rejoin && !['FAILED', 'PARTIAL'].includes(session.status))) return null;
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.sessionId, sessionId),
            eq(meetingCaptureAttempts.organizationId, organizationId),
          ),
        )
        .orderBy(desc(meetingCaptureAttempts.attemptNumber))
        .limit(1)
        .for('update');
      if (
        attempt &&
        !attempt.providerAttemptId &&
        (['CREATED', 'UNKNOWN'].includes(attempt.status) ||
          attempt.failureReason === 'provider_lookup_ambiguous_manual_resolution')
      ) {
        return null;
      }
      const isActive = Boolean(attempt && activeAttempt(attempt.status as CaptureAttemptStatus));
      if (isActive && !rejoin) return null;
      if (attempt && isActive) {
        await tx
          .update(meetingCaptureAttempts)
          .set({
            status: 'FAILED',
            rawStatusCode: 'rejoin_requested',
            failureReason: 'rejoin_requested',
            failedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(meetingCaptureAttempts.id, attempt.id),
              eq(meetingCaptureAttempts.organizationId, organizationId),
            ),
          );
      }
      await tx
        .update(meetingCaptureSessions)
        .set({
          status: 'REQUESTED',
          source: 'RETRY',
          scheduledJoinAt: resolveRetryScheduledJoinAt(
            session.calendarEventId,
            session.scheduledJoinAt,
            now,
          ),
          lastError: null,
          version: sql`${meetingCaptureSessions.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureSessions.id, sessionId),
            eq(meetingCaptureSessions.organizationId, organizationId),
          ),
        );
      return {
        ...(attempt?.providerAttemptId ? { providerAttemptId: attempt.providerAttemptId } : {}),
        active: isActive,
      };
    });
  }

  async completeDispatch(
    claim: CaptureDispatchClaim,
    snapshot: CaptureAttemptSnapshot,
    now: Date,
  ): Promise<boolean> {
    return this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, claim.sessionId),
            eq(meetingCaptureSessions.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, claim.attemptId),
            eq(meetingCaptureAttempts.sessionId, claim.sessionId),
            eq(meetingCaptureAttempts.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const [calendarEvent] = claim.calendarEventId
        ? await tx
            .select({ materialChangeVersion: calendarEvents.materialChangeVersion })
            .from(calendarEvents)
            .where(
              and(
                eq(calendarEvents.id, claim.calendarEventId),
                eq(calendarEvents.organizationId, claim.organizationId),
              ),
            )
            .limit(1)
            .for('update')
        : [];
      if (
        !session ||
        !attempt ||
        session.status !== 'DISPATCHING' ||
        session.version !== claim.sessionVersion ||
        attempt.status !== 'CREATED' ||
        attempt.attemptNumber !== claim.attemptNumber ||
        attempt.providerAttemptId ||
        (claim.calendarEventId &&
          (!calendarEvent || calendarEvent.materialChangeVersion !== claim.materialChangeVersion))
      ) {
        return false;
      }
      const next = this.reduceSnapshot(
        session.status,
        attempt.status as CaptureAttemptStatus,
        session.requiredArtifactTypes,
        session.fatalObserved,
        attempt.providerMetadata,
        snapshot,
        snapshot.artifacts,
      );
      const attemptUpdate = await tx
        .update(meetingCaptureAttempts)
        .set({
          providerAttemptId: snapshot.providerAttemptId,
          status: next.attemptStatus,
          rawStatusCode: next.rawAttemptCode,
          rawStatusSubCode: next.rawAttemptSubCode,
          providerMetadata: {
            ...snapshot.metadata,
            local_capture_id: claim.attemptId,
            _last_occurred_at: next.lastAttemptEventAt ?? snapshot.occurredAt,
          },
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureAttempts.id, claim.attemptId),
            eq(meetingCaptureAttempts.sessionId, claim.sessionId),
            eq(meetingCaptureAttempts.organizationId, claim.organizationId),
            eq(meetingCaptureAttempts.status, 'CREATED'),
            sql`${meetingCaptureAttempts.providerAttemptId} is null`,
          ),
        );
      const sessionUpdate = await tx
        .update(meetingCaptureSessions)
        .set({
          status: next.sessionStatus,
          lastProviderCode: next.rawAttemptCode,
          lastProviderSubCode: next.rawAttemptSubCode,
          fatalObserved: session.fatalObserved || next.fatalObserved,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureSessions.id, claim.sessionId),
            eq(meetingCaptureSessions.organizationId, claim.organizationId),
            eq(meetingCaptureSessions.status, 'DISPATCHING'),
            eq(meetingCaptureSessions.version, claim.sessionVersion),
          ),
        );
      if ((attemptUpdate.rowCount ?? 0) !== 1 || (sessionUpdate.rowCount ?? 0) !== 1) {
        throw new Error('Capture dispatch finalization CAS was lost');
      }
      return true;
    });
  }

  async markDispatchAmbiguous(
    claim: CaptureDispatchClaim,
    reason: string,
    now: Date,
  ): Promise<void> {
    await this.markDispatch(
      claim,
      'UNKNOWN',
      'provider_create_outcome_unknown',
      reason,
      now,
      false,
    );
  }

  async markDispatchFailed(claim: CaptureDispatchClaim, reason: string, now: Date): Promise<void> {
    await this.markDispatch(claim, 'FAILED', 'dispatch_failed', reason, now, true);
  }

  async listDueSessions(_now: Date, through: Date, limit: number): Promise<readonly string[]> {
    return this.drizzle.db
      .select({ id: meetingCaptureSessions.id })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.status, 'REQUESTED'),
          lte(meetingCaptureSessions.scheduledJoinAt, through),
        ),
      )
      .orderBy(asc(meetingCaptureSessions.scheduledJoinAt))
      .limit(limit)
      .then((rows) => rows.map((row) => row.id));
  }

  async listActiveAttempts(updatedBefore: Date, limit: number) {
    return this.listReconcile(
      and(
        or(
          inArray(meetingCaptureSessions.status, RECONCILABLE_CAPTURE_SESSION_STATUSES),
          and(
            inArray(meetingCaptureAttempts.status, ['CREATED', 'UNKNOWN']),
            sql`${meetingCaptureAttempts.providerAttemptId} is null`,
          ),
          and(
            eq(meetingCaptureSessions.status, 'CANCEL_REQUESTED'),
            inArray(meetingCaptureAttempts.status, ['FAILED', 'DONE']),
            sql`${meetingCaptureAttempts.providerAttemptId} is not null`,
          ),
          sql`${meetingCaptureAttempts.providerMetadata}->>'_compensation_pending' in ('cancel', 'replacement')`,
        ),
        lt(meetingCaptureSessions.updatedAt, updatedBefore),
      ),
      limit,
    );
  }

  async listRecentUnresolved(since: Date, limit: number) {
    return this.listReconcile(
      and(
        or(
          and(
            inArray(meetingCaptureAttempts.status, ['CREATED', 'UNKNOWN']),
            sql`${meetingCaptureAttempts.providerAttemptId} is null`,
          ),
          sql`${meetingCaptureAttempts.providerMetadata}->>'_compensation_pending' in ('cancel', 'replacement')`,
        ),
        lte(meetingCaptureAttempts.createdAt, new Date()),
        sql`${meetingCaptureAttempts.createdAt} >= ${since}`,
      ),
      limit,
    );
  }

  async listStuckArtifacts(updatedBefore: Date, limit: number) {
    return this.listReconcile(
      and(
        inArray(meetingCaptureArtifacts.status, ['PENDING', 'PROCESSING', 'AVAILABLE']),
        lt(meetingCaptureArtifacts.updatedAt, updatedBefore),
      ),
      limit,
      true,
    );
  }

  async applyProviderSnapshot(
    attempt: CaptureReconcileAttempt,
    snapshot: CaptureAttemptSnapshot,
    artifacts: readonly CaptureArtifactSnapshot[],
    now: Date,
    replacementRequired = false,
  ): Promise<{ accepted: boolean; compensation: 'replacement' | 'cancel' | null }> {
    return this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, attempt.sessionId),
            eq(meetingCaptureSessions.organizationId, attempt.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const [currentAttempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, attempt.attemptId),
            eq(meetingCaptureAttempts.sessionId, attempt.sessionId),
            eq(meetingCaptureAttempts.organizationId, attempt.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const unresolved = !attempt.providerAttemptId;
      const [calendarEvent] = session?.calendarEventId
        ? await tx
            .select({ materialChangeVersion: calendarEvents.materialChangeVersion })
            .from(calendarEvents)
            .where(
              and(
                eq(calendarEvents.id, session.calendarEventId),
                eq(calendarEvents.organizationId, attempt.organizationId),
              ),
            )
            .limit(1)
            .for('update')
        : [];
      if (
        !session ||
        !currentAttempt ||
        (unresolved &&
          (!['DISPATCHING', 'CANCEL_REQUESTED', 'CANCELLED'].includes(session.status) ||
            !['CREATED', 'UNKNOWN'].includes(currentAttempt.status) ||
            currentAttempt.providerAttemptId)) ||
        (!unresolved &&
          (currentAttempt.providerAttemptId !== snapshot.providerAttemptId ||
            session.version !== attempt.sessionVersion ||
            !RECONCILABLE_CAPTURE_SESSION_STATUSES.includes(
              session.status as (typeof RECONCILABLE_CAPTURE_SESSION_STATUSES)[number],
            ) ||
            (session.status === 'CANCEL_REQUESTED' &&
              !['FAILED', 'DONE'].includes(currentAttempt.status))))
      ) {
        return { accepted: false, compensation: null };
      }
      const cancellationIntent = ['CANCEL_REQUESTED', 'CANCELLED'].includes(session.status);
      const reservedMaterialVersion = Number(
        currentAttempt.providerMetadata?._material_change_version,
      );
      const reservedSessionVersion = Number(
        currentAttempt.providerMetadata?._dispatch_session_version,
      );
      const effectiveReplacementRequired =
        replacementRequired ||
        (unresolved &&
          Number.isInteger(reservedSessionVersion) &&
          session.version !== reservedSessionVersion) ||
        (Boolean(session.calendarEventId) &&
          Number.isInteger(reservedMaterialVersion) &&
          Boolean(calendarEvent) &&
          calendarEvent.materialChangeVersion !== reservedMaterialVersion);
      const next = this.reduceSnapshot(
        session.status,
        currentAttempt.status as CaptureAttemptStatus,
        session.requiredArtifactTypes,
        session.fatalObserved,
        currentAttempt.providerMetadata,
        snapshot,
        artifacts,
      );
      // A reconciled terminal snapshot is controlling evidence only when it
      // advances this exact attempt's observed provider event. A stale DONE or
      // FAILED response may still refresh evidence/artifacts, never ownership.
      const acceptedTerminalTransition =
        ['DONE', 'FAILED'].includes(snapshot.status) &&
        currentAttempt.status !== snapshot.status &&
        next.attemptStatus === snapshot.status &&
        next.lastAttemptEventAt === snapshot.occurredAt;
      const updatedAttempt = await tx
        .update(meetingCaptureAttempts)
        .set({
          providerAttemptId: snapshot.providerAttemptId,
          status: next.attemptStatus,
          rawStatusCode: next.rawAttemptCode,
          rawStatusSubCode: next.rawAttemptSubCode,
          providerMetadata: {
            ...currentAttempt.providerMetadata,
            ...snapshot.metadata,
            local_capture_id: attempt.localCaptureId,
            _last_occurred_at: next.lastAttemptEventAt ?? snapshot.occurredAt,
            _dispatch_session_version:
              currentAttempt.providerMetadata?._dispatch_session_version ?? '',
            _material_change_version:
              currentAttempt.providerMetadata?._material_change_version ?? '',
            _compensation_pending: cancellationIntent
              ? 'cancel'
              : effectiveReplacementRequired
                ? 'replacement'
                : '',
          },
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureAttempts.id, attempt.attemptId),
            eq(meetingCaptureAttempts.sessionId, attempt.sessionId),
            eq(meetingCaptureAttempts.organizationId, attempt.organizationId),
          ),
        );
      for (const artifact of artifacts) {
        await tx
          .insert(meetingCaptureArtifacts)
          .values({
            id: createId(),
            organizationId: attempt.organizationId,
            sessionId: attempt.sessionId,
            attemptId: attempt.attemptId,
            provider: snapshot.provider,
            providerArtifactId: artifact.providerArtifactId,
            providerRecordingId: artifact.providerRecordingId,
            type: artifact.type,
            status: artifact.status,
            rawStatusCode: artifact.rawCode,
            rawStatusSubCode: artifact.rawSubCode,
            providerExpiresAt: artifact.expiresAt ? new Date(artifact.expiresAt) : undefined,
            occurredAt: new Date(artifact.occurredAt),
            availableAt: artifact.status === 'AVAILABLE' ? now : undefined,
          })
          .onConflictDoUpdate({
            target: [meetingCaptureArtifacts.provider, meetingCaptureArtifacts.providerArtifactId],
            set: {
              status: artifact.status,
              rawStatusCode: artifact.rawCode,
              rawStatusSubCode: artifact.rawSubCode,
              // Scrub any historic bearer URL when reconciliation touches the
              // artifact; the worker always refreshes it in-memory instead.
              providerDownloadUrl: null,
              providerExpiresAt: artifact.expiresAt ? new Date(artifact.expiresAt) : undefined,
              occurredAt: new Date(artifact.occurredAt),
              updatedAt: now,
            },
          });
        // Provider snapshots can discover an artifact before the webhook (or
        // after a webhook was dropped). Queue the durable transcript work in
        // the same transaction as that visibility transition. Deliberately do
        // not persist provider download URLs: they are bearer credentials and
        // the ingestion client refreshes a short-lived URL inside its boundary.
        if (snapshot.provider !== 'recall' || artifact.type !== 'TRANSCRIPT') continue;
        const [persistedArtifact] = await tx
          .select({
            id: meetingCaptureArtifacts.id,
            providerRecordingId: meetingCaptureArtifacts.providerRecordingId,
            status: meetingCaptureArtifacts.status,
          })
          .from(meetingCaptureArtifacts)
          .where(
            and(
              eq(meetingCaptureArtifacts.provider, 'recall'),
              eq(meetingCaptureArtifacts.providerArtifactId, artifact.providerArtifactId),
              eq(meetingCaptureArtifacts.organizationId, attempt.organizationId),
              eq(meetingCaptureArtifacts.sessionId, attempt.sessionId),
              eq(meetingCaptureArtifacts.attemptId, attempt.attemptId),
            ),
          )
          .limit(1)
          .for('update');
        if (persistedArtifact?.status === 'AVAILABLE' && persistedArtifact.providerRecordingId) {
          await tx
            .insert(meetingCaptureTranscriptIngestionJobs)
            .values({
              id: createId(),
              organizationId: attempt.organizationId,
              sessionId: attempt.sessionId,
              attemptId: attempt.attemptId,
              artifactId: persistedArtifact.id,
              providerRecordingId: persistedArtifact.providerRecordingId,
              status: 'PENDING',
              nextRunAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing({
              target: [
                meetingCaptureTranscriptIngestionJobs.organizationId,
                meetingCaptureTranscriptIngestionJobs.artifactId,
              ],
            });
        }
      }
      const updatedSession = await tx
        .update(meetingCaptureSessions)
        .set({
          status: cancellationIntent
            ? session.status
            : effectiveReplacementRequired
              ? 'CANCEL_REQUESTED'
              : next.sessionStatus,
          lastProviderCode: next.rawAttemptCode,
          lastProviderSubCode: next.rawAttemptSubCode,
          fatalObserved: session.fatalObserved || next.fatalObserved,
          lastError: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureSessions.id, attempt.sessionId),
            eq(meetingCaptureSessions.organizationId, attempt.organizationId),
          ),
        );
      if ((updatedAttempt.rowCount ?? 0) !== 1 || (updatedSession.rowCount ?? 0) !== 1) {
        throw new Error('Capture snapshot persistence CAS was lost');
      }
      if (
        this.botTerminalizer &&
        acceptedTerminalTransition &&
        currentAttempt.botAuthorityId &&
        currentAttempt.botOccurrenceId &&
        currentAttempt.botOwnershipGeneration
      ) {
        try {
          await this.botTerminalizer.terminalizeInTransaction(tx as never, {
            organizationId: attempt.organizationId,
            sessionId: attempt.sessionId,
            attemptId: currentAttempt.id,
            botAuthorityId: currentAttempt.botAuthorityId,
            botOccurrenceId: currentAttempt.botOccurrenceId,
            botOwnershipGeneration: currentAttempt.botOwnershipGeneration,
            terminalState: snapshot.status === 'DONE' ? 'COMPLETED' : 'CANCELLED',
            now,
          });
        } catch {
          // Snapshot evidence remains committed; stale lineage cannot control
          // a newer ownership generation.
        }
      }
      return {
        accepted: true,
        compensation: cancellationIntent
          ? 'cancel'
          : effectiveReplacementRequired
            ? 'replacement'
            : null,
      };
    });
  }

  async resolveUnknownCreate(
    attempt: CaptureReconcileAttempt,
    outcome: Exclude<CaptureAttemptLookupOutcome, { kind: 'found' }>,
    now: Date,
  ): Promise<'not_found' | 'ambiguous' | 'provider_failure' | 'stale'> {
    return this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, attempt.sessionId),
            eq(meetingCaptureSessions.organizationId, attempt.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const [currentAttempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, attempt.attemptId),
            eq(meetingCaptureAttempts.sessionId, attempt.sessionId),
            eq(meetingCaptureAttempts.organizationId, attempt.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !session ||
        !currentAttempt ||
        !['DISPATCHING', 'CANCEL_REQUESTED', 'CANCELLED'].includes(session.status) ||
        !['CREATED', 'UNKNOWN'].includes(currentAttempt.status) ||
        currentAttempt.providerAttemptId
      ) {
        return 'stale';
      }
      if (outcome.kind === 'provider_failure') {
        await tx
          .update(meetingCaptureSessions)
          .set({ lastError: 'provider_lookup_failed', updatedAt: now })
          .where(
            and(
              eq(meetingCaptureSessions.id, attempt.sessionId),
              eq(meetingCaptureSessions.organizationId, attempt.organizationId),
            ),
          );
        return 'provider_failure';
      }
      const ambiguous = outcome.kind === 'ambiguous';
      const cancellationIntent = ['CANCEL_REQUESTED', 'CANCELLED'].includes(session.status);
      const updatedAttempt = await tx
        .update(meetingCaptureAttempts)
        .set({
          status: 'FAILED',
          rawStatusCode: ambiguous ? 'provider_lookup_ambiguous' : 'provider_lookup_not_found',
          failureReason: ambiguous
            ? 'provider_lookup_ambiguous_manual_resolution'
            : 'provider_lookup_not_found',
          failedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureAttempts.id, attempt.attemptId),
            eq(meetingCaptureAttempts.organizationId, attempt.organizationId),
            inArray(meetingCaptureAttempts.status, ['CREATED', 'UNKNOWN']),
            sql`${meetingCaptureAttempts.providerAttemptId} is null`,
          ),
        );
      const updatedSession = await tx
        .update(meetingCaptureSessions)
        .set({
          status: cancellationIntent ? session.status : ambiguous ? 'FAILED' : 'REQUESTED',
          source: cancellationIntent || ambiguous ? session.source : 'RETRY',
          lastError: ambiguous
            ? 'provider_lookup_ambiguous_manual_resolution'
            : 'provider_lookup_not_found',
          version: sql`${meetingCaptureSessions.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureSessions.id, attempt.sessionId),
            eq(meetingCaptureSessions.organizationId, attempt.organizationId),
            eq(meetingCaptureSessions.status, session.status),
          ),
        );
      if ((updatedAttempt.rowCount ?? 0) !== 1 || (updatedSession.rowCount ?? 0) !== 1) {
        throw new Error('Unknown capture resolution CAS was lost');
      }
      return ambiguous ? 'ambiguous' : 'not_found';
    });
  }

  async recordProviderMediaDeleted(attempt: CaptureReconcileAttempt, now: Date): Promise<void> {
    await this.drizzle.db
      .update(meetingCaptureArtifacts)
      .set({
        status: 'DELETED',
        rawStatusCode: 'provider_media_deleted',
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(meetingCaptureArtifacts.attemptId, attempt.attemptId));
  }

  private async markDispatch(
    claim: CaptureDispatchClaim,
    status: 'UNKNOWN' | 'FAILED',
    rawStatusCode: string,
    reason: string,
    now: Date,
    terminal: boolean,
  ): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, claim.sessionId),
            eq(meetingCaptureSessions.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, claim.attemptId),
            eq(meetingCaptureAttempts.sessionId, claim.sessionId),
            eq(meetingCaptureAttempts.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !session ||
        !attempt ||
        session.status !== 'DISPATCHING' ||
        session.version !== claim.sessionVersion ||
        attempt.status !== 'CREATED' ||
        attempt.providerAttemptId ||
        attempt.attemptNumber !== claim.attemptNumber
      ) {
        return;
      }
      await tx
        .update(meetingCaptureAttempts)
        .set({
          status,
          rawStatusCode,
          failureReason: reason,
          ...(terminal ? { failedAt: now } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureAttempts.id, claim.attemptId),
            eq(meetingCaptureAttempts.organizationId, claim.organizationId),
            eq(meetingCaptureAttempts.status, 'CREATED'),
            sql`${meetingCaptureAttempts.providerAttemptId} is null`,
          ),
        );
      await tx
        .update(meetingCaptureSessions)
        .set({ status: terminal ? 'FAILED' : 'DISPATCHING', lastError: reason, updatedAt: now })
        .where(
          and(
            eq(meetingCaptureSessions.id, claim.sessionId),
            eq(meetingCaptureSessions.organizationId, claim.organizationId),
            eq(meetingCaptureSessions.status, 'DISPATCHING'),
          ),
        );
    });
  }

  private async listReconcile(where: ReturnType<typeof and>, limit: number, artifacts = false) {
    const query = this.drizzle.db
      .select({
        sessionId: meetingCaptureSessions.id,
        organizationId: meetingCaptureSessions.organizationId,
        attemptId: meetingCaptureAttempts.id,
        attemptStatus: meetingCaptureAttempts.status,
        providerAttemptId: meetingCaptureAttempts.providerAttemptId,
        localCaptureId: meetingCaptureAttempts.id,
        status: meetingCaptureSessions.status,
        sessionVersion: meetingCaptureSessions.version,
        materialChangeVersion: calendarEvents.materialChangeVersion,
        fatalObserved: meetingCaptureSessions.fatalObserved,
        providerMetadata: meetingCaptureAttempts.providerMetadata,
        policySnapshot: meetingCaptureSessions.policySnapshot,
        endedAt: meetingCaptureSessions.endedAt,
        botAuthorityId: meetingCaptureAttempts.botAuthorityId,
        botOccurrenceId: meetingCaptureAttempts.botOccurrenceId,
        botOwnershipGeneration: meetingCaptureAttempts.botOwnershipGeneration,
      })
      .from(meetingCaptureSessions)
      .innerJoin(
        meetingCaptureAttempts,
        eq(meetingCaptureAttempts.sessionId, meetingCaptureSessions.id),
      )
      .leftJoin(
        calendarEvents,
        and(
          eq(calendarEvents.id, meetingCaptureSessions.calendarEventId),
          eq(calendarEvents.organizationId, meetingCaptureSessions.organizationId),
        ),
      );
    const rows = artifacts
      ? await query
          .innerJoin(
            meetingCaptureArtifacts,
            eq(meetingCaptureArtifacts.attemptId, meetingCaptureAttempts.id),
          )
          .where(where)
          .limit(limit)
      : await query.where(where).limit(limit);
    return rows.map((row) => ({
      sessionId: row.sessionId,
      organizationId: row.organizationId,
      attemptId: row.attemptId,
      attemptStatus: row.attemptStatus,
      providerAttemptId: row.providerAttemptId,
      localCaptureId: row.localCaptureId,
      status: row.status,
      sessionVersion: row.sessionVersion,
      materialChangeVersion: row.materialChangeVersion,
      reservationMaterialChangeVersion:
        row.providerMetadata &&
        typeof row.providerMetadata === 'object' &&
        typeof row.providerMetadata._material_change_version === 'string' &&
        Number.isInteger(Number(row.providerMetadata._material_change_version))
          ? Number(row.providerMetadata._material_change_version)
          : null,
      fatalObserved: row.fatalObserved,
      lastAttemptEventAt:
        row.providerMetadata &&
        typeof row.providerMetadata === 'object' &&
        typeof row.providerMetadata._last_occurred_at === 'string'
          ? row.providerMetadata._last_occurred_at
          : null,
      compensationPending:
        row.providerMetadata &&
        typeof row.providerMetadata === 'object' &&
        (row.providerMetadata._compensation_pending === 'cancel' ||
          row.providerMetadata._compensation_pending === 'replacement')
          ? (row.providerMetadata._compensation_pending as 'cancel' | 'replacement')
          : null,
      retentionHours: row.policySnapshot.retentionHours,
      endedAt: row.endedAt,
      botAuthorityId: row.botAuthorityId,
      botOccurrenceId: row.botOccurrenceId,
      botOwnershipGeneration: row.botOwnershipGeneration,
    }));
  }

  private sessionStatus(status: CaptureAttemptStatus): CaptureSessionStatus {
    if (
      [
        'JOINING',
        'WAITING_ROOM',
        'IN_CALL_NOT_RECORDING',
        'RECORDING_PERMISSION_ALLOWED',
        'RECORDING',
      ].includes(status)
    )
      return 'ACTIVE';
    if (status === 'CALL_ENDED') return 'PROCESSING';
    if (status === 'DONE') return 'COMPLETED';
    if (status === 'FAILED') return 'FAILED';
    return 'SCHEDULED';
  }

  private reduceSnapshot(
    sessionStatus: CaptureSessionStatus,
    attemptStatus: CaptureAttemptStatus,
    requiredArtifactTypes: readonly import('../contracts/capture.types').CaptureArtifactType[],
    fatalObserved: boolean,
    providerMetadata: Readonly<Record<string, string>> | null,
    snapshot: CaptureAttemptSnapshot,
    artifacts: readonly CaptureArtifactSnapshot[],
  ) {
    const lastAttemptEventAt =
      providerMetadata && typeof providerMetadata._last_occurred_at === 'string'
        ? providerMetadata._last_occurred_at
        : undefined;
    const attemptState = reduceCaptureProviderEvent(
      {
        sessionStatus:
          sessionStatus === 'DISPATCHING' && ['CREATED', 'UNKNOWN'].includes(attemptStatus)
            ? 'REQUESTED'
            : sessionStatus,
        attemptStatus,
        ...(lastAttemptEventAt ? { lastAttemptEventAt } : {}),
        artifacts: {},
        requiredArtifactTypes,
        fatalObserved,
      },
      {
        id: `snapshot:${snapshot.providerAttemptId}:${snapshot.occurredAt}`,
        provider: snapshot.provider,
        providerAttemptId: snapshot.providerAttemptId,
        kind: 'ATTEMPT_STATUS',
        occurredAt: snapshot.occurredAt,
        status: snapshot.status,
        rawCode: snapshot.rawCode,
        ...(snapshot.rawSubCode ? { rawSubCode: snapshot.rawSubCode } : {}),
      },
    );
    return artifacts.reduce(
      (state, artifact) =>
        reduceCaptureProviderEvent(state, {
          id: `snapshot-artifact:${artifact.id}:${artifact.occurredAt}`,
          provider: snapshot.provider,
          providerAttemptId: snapshot.providerAttemptId,
          kind: 'ARTIFACT_STATUS',
          occurredAt: artifact.occurredAt,
          artifact,
        }),
      attemptState,
    );
  }
}
