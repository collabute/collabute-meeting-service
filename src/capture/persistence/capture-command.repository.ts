import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, lt, lte, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  calendarEvents,
  meetingCaptureCommands,
  meetingCaptureSessions,
} from '../../database';
import {
  assertCaptureCommandTarget,
  assertCaptureCommandOwnershipFence,
  completeCaptureCommand,
  nextCaptureCommandLease,
  retryCaptureCommand,
  type CaptureCommandType,
} from '../../database/schema/meeting-capture.contracts';
import type { CaptureCalendarEvent } from '../scheduler/capture-scheduler.types';

const PRODUCTION_TYPES: CaptureCommandType[] = ['PLAN', 'CANCEL', 'RETRY', 'REJOIN'];

export interface ClaimedCaptureCommand {
  commandId: string;
  organizationId: string;
  sessionId: string | null;
  calendarEventId: string | null;
  occurrenceId: string | null;
  expectedOwnershipGeneration: number | null;
  botAuthorityId?: string | null;
  botExecutionKind?: 'BOT_EXECUTION' | null;
  actorUserId: string | null;
  type: 'PLAN' | 'CANCEL' | 'RETRY' | 'REJOIN';
  targetKind: 'MANUAL' | 'CALENDAR' | 'SESSION';
  idempotencyKey: string;
  requestPayload: Record<string, unknown>;
  leaseGeneration: number;
}

@Injectable()
export class CaptureCommandRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async claimNext(now: Date, leaseDurationMs: number): Promise<ClaimedCaptureCommand | null> {
    return this.drizzle.db.transaction(async (tx) => {
      await tx
        .update(meetingCaptureCommands)
        .set({
          status: 'DEAD_LETTERED',
          leaseExpiresAt: null,
          nextRunAt: null,
          processedAt: now,
          lastErrorCode: 'LEASE_EXHAUSTED',
          updatedAt: now,
        })
        .where(
          and(
            inArray(meetingCaptureCommands.type, PRODUCTION_TYPES),
            or(
              inArray(meetingCaptureCommands.status, ['PENDING', 'RETRY_PENDING']),
              and(
                eq(meetingCaptureCommands.status, 'PROCESSING'),
                lte(meetingCaptureCommands.leaseExpiresAt, now),
              ),
            ),
            sql`${meetingCaptureCommands.attemptCount} >= ${meetingCaptureCommands.maxAttempts}`,
          ),
        );

      const [command] = await tx
        .select()
        .from(meetingCaptureCommands)
        .where(
          and(
            inArray(meetingCaptureCommands.type, PRODUCTION_TYPES),
            or(
              and(
                inArray(meetingCaptureCommands.status, ['PENDING', 'RETRY_PENDING']),
                lte(meetingCaptureCommands.nextRunAt, now),
              ),
              and(
                eq(meetingCaptureCommands.status, 'PROCESSING'),
                lte(meetingCaptureCommands.leaseExpiresAt, now),
              ),
            ),
            lt(meetingCaptureCommands.attemptCount, meetingCaptureCommands.maxAttempts),
          ),
        )
        .orderBy(
          asc(
            sql`coalesce(${meetingCaptureCommands.nextRunAt}, ${meetingCaptureCommands.leaseExpiresAt})`,
          ),
          asc(meetingCaptureCommands.createdAt),
        )
        .limit(1)
        .for('update', { skipLocked: true });
      if (!command) return null;

      const target = {
        kind: command.targetKind,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
        ...(command.calendarEventId ? { calendarEventId: command.calendarEventId } : {}),
      };
      assertCaptureCommandTarget({
        type: command.type,
        target,
        payloadVersion: 1,
        payload: command.requestPayload,
      });
      assertCaptureCommandOwnershipFence({
        type: command.type,
        targetKind: command.targetKind,
        occurrenceId: command.occurrenceId,
        expectedOwnershipGeneration: command.expectedOwnershipGeneration,
      });
      const leased = nextCaptureCommandLease(
        command,
        { expectedStatus: command.status, expectedGeneration: command.leaseGeneration },
        now,
        leaseDurationMs,
      );
      const updated = await tx
        .update(meetingCaptureCommands)
        .set({
          status: leased.status,
          attemptCount: leased.attemptCount,
          leaseGeneration: leased.leaseGeneration,
          leaseExpiresAt: leased.leaseExpiresAt,
          nextRunAt: leased.nextRunAt,
          processedAt: leased.processedAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureCommands.id, command.id),
            eq(meetingCaptureCommands.organizationId, command.organizationId),
            eq(meetingCaptureCommands.status, command.status),
            eq(meetingCaptureCommands.leaseGeneration, command.leaseGeneration),
          ),
        );
      if ((updated.rowCount ?? 0) !== 1) throw new Error('Capture command lease CAS was lost');
      if (
        !['PLAN', 'CANCEL', 'RETRY', 'REJOIN'].includes(command.type) ||
        !['MANUAL', 'CALENDAR', 'SESSION'].includes(command.targetKind)
      ) {
        throw new Error('Unsupported production capture command');
      }
      return {
        commandId: command.id,
        organizationId: command.organizationId,
        sessionId: command.sessionId,
        calendarEventId: command.calendarEventId,
        occurrenceId: command.occurrenceId,
        expectedOwnershipGeneration: command.expectedOwnershipGeneration,
        botAuthorityId: command.botAuthorityId,
        botExecutionKind: command.botExecutionKind === 'BOT_EXECUTION' ? 'BOT_EXECUTION' : null,
        actorUserId: command.actorUserIdSnapshot,
        type: command.type as ClaimedCaptureCommand['type'],
        targetKind: command.targetKind as ClaimedCaptureCommand['targetKind'],
        idempotencyKey: command.idempotencyKey,
        requestPayload: command.requestPayload,
        leaseGeneration: leased.leaseGeneration,
      };
    });
  }

  async loadCalendarPlan(command: ClaimedCaptureCommand): Promise<CaptureCalendarEvent | null> {
    if (!command.calendarEventId) return null;
    const version = Number(command.requestPayload.materialChangeVersion);
    if (!Number.isInteger(version)) return null;
    const [event] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.id, command.calendarEventId),
          eq(calendarEvents.organizationId, command.organizationId),
          eq(calendarEvents.materialChangeVersion, version),
        ),
      )
      .limit(1);
    if (!event) return null;
    return {
      id: event.id,
      organizationId: event.organizationId,
      userId: event.userId,
      externalEventId: event.externalEventId,
      startTime: event.startTime,
      endTime: event.endTime,
      meetingUrl: event.meetingUrl,
      meetingPlatform: event.meetingPlatform,
      organizerIsSelf: event.organizerIsSelf,
      selfResponseStatus: event.selfResponseStatus,
      eventStatus: event.eventStatus,
      isDismissed: event.isDismissed,
      materialChangeVersion: event.materialChangeVersion,
    };
  }

  async loadManualSession(command: ClaimedCaptureCommand): Promise<{ id: string } | null> {
    const [session] = await this.drizzle.db
      .select({ id: meetingCaptureSessions.id })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.organizationId, command.organizationId),
          eq(meetingCaptureSessions.idempotencyKey, command.idempotencyKey),
          ...(command.actorUserId
            ? [eq(meetingCaptureSessions.createdBy, command.actorUserId)]
            : []),
        ),
      )
      .limit(1);
    return session ?? null;
  }

  complete(command: ClaimedCaptureCommand, now: Date): Promise<void> {
    return this.finish(command, now, null);
  }

  retry(command: ClaimedCaptureCommand, now: Date, nextRunAt: Date): Promise<void> {
    return this.finish(command, now, nextRunAt);
  }

  private async finish(
    claim: ClaimedCaptureCommand,
    now: Date,
    nextRunAt: Date | null,
  ): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      const [command] = await tx
        .select()
        .from(meetingCaptureCommands)
        .where(
          and(
            eq(meetingCaptureCommands.id, claim.commandId),
            eq(meetingCaptureCommands.organizationId, claim.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!command) throw new Error('Capture command no longer exists');
      const cas = {
        expectedStatus: 'PROCESSING' as const,
        expectedGeneration: claim.leaseGeneration,
      };
      const finished = nextRunAt
        ? retryCaptureCommand(command, cas, nextRunAt, 'INTERNAL_RETRYABLE', now)
        : completeCaptureCommand(command, cas, 'SUCCEEDED', now);
      const updated = await tx
        .update(meetingCaptureCommands)
        .set({
          status: finished.status,
          leaseExpiresAt: finished.leaseExpiresAt,
          nextRunAt: finished.nextRunAt,
          processedAt: finished.processedAt,
          lastErrorCode: finished.lastErrorCode,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureCommands.id, claim.commandId),
            eq(meetingCaptureCommands.organizationId, claim.organizationId),
            eq(meetingCaptureCommands.status, 'PROCESSING'),
            eq(meetingCaptureCommands.leaseGeneration, claim.leaseGeneration),
            gt(meetingCaptureCommands.leaseExpiresAt, now),
          ),
        );
      if ((updated.rowCount ?? 0) !== 1) throw new Error('Capture command completion CAS was lost');
    });
  }
}
