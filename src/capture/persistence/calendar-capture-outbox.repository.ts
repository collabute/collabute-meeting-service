import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, lt, lte, or, sql } from 'drizzle-orm';
import {
  type CalendarProvider,
  DrizzleService,
  calendarEvents,
  createId,
  meetingCaptureCommands,
} from '../../database';
import type { Database } from '../../database/drizzle.service';
import {
  captureCommandFingerprint,
  completeCaptureCommand,
  nextCaptureCommandLease,
  requeueDeadLetteredCaptureCommand,
  reserveCaptureCommandActor,
  resolveCaptureCommandReplay,
  retryCaptureCommand,
} from '../../database/schema/meeting-capture.contracts';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export type CalendarCancellationReason = 'PROVIDER_CANCELLED' | 'INTEGRATION_DISCONNECTED';

export interface CalendarCancellationResult {
  calendarEventId: string;
  commandId: string;
  materialChangeVersion: number;
  tombstoned: boolean;
}

export interface CalendarPlanResult {
  calendarEventId: string;
  commandId: string;
  materialChangeVersion: number;
}

export interface ClaimedCalendarCancellation {
  commandId: string;
  organizationId: string;
  calendarEventId: string;
  materialChangeVersion: number;
  leaseGeneration: number;
}

interface CalendarCancellationInput {
  userId: string;
  organizationId: string;
  provider: CalendarProvider;
  reason: CalendarCancellationReason;
  now?: Date;
}

interface ProviderEventCancellationInput extends CalendarCancellationInput {
  externalEventId: string;
}

function cancellationIdempotencyKey(
  organizationId: string,
  calendarEventId: string,
  materialChangeVersion: number,
): string {
  const digest = createHash('sha256')
    .update(`${organizationId}:${calendarEventId}:${materialChangeVersion}`)
    .digest('hex');
  return `calendar-cancel:${digest}`;
}

function planIdempotencyKey(
  organizationId: string,
  calendarEventId: string,
  materialChangeVersion: number,
): string {
  const digest = createHash('sha256')
    .update(`${organizationId}:${calendarEventId}:${materialChangeVersion}`)
    .digest('hex');
  return `calendar-plan:${digest}`;
}

/**
 * Owns the atomic calendar tombstone + capture cancellation reservation boundary.
 * The database schema and command contract are gateway-owned; this service only
 * consumes their meeting-service copies.
 */
@Injectable()
export class CalendarCaptureOutboxRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  /**
   * Reserves automatic calendar planning inside the caller's event-upsert
   * transaction. Callers must hold the tenant-scoped event/provider lock.
   */
  async reserveCalendarPlan(
    tx: Transaction,
    event: Pick<
      typeof calendarEvents.$inferSelect,
      'id' | 'organizationId' | 'materialChangeVersion'
    >,
    now: Date,
  ): Promise<CalendarPlanResult> {
    if (!event.id.trim() || !event.organizationId.trim()) {
      throw new Error('Calendar planning requires event and organization identity');
    }
    if (!Number.isInteger(event.materialChangeVersion) || event.materialChangeVersion < 1) {
      throw new Error('Calendar planning requires a positive material version');
    }

    const payload = { materialChangeVersion: event.materialChangeVersion } as const;
    const target = { kind: 'CALENDAR' as const, calendarEventId: event.id };
    const requestFingerprint = captureCommandFingerprint({
      type: 'PLAN',
      target,
      payloadVersion: 1,
      payload,
    });
    const idempotencyKey = planIdempotencyKey(
      event.organizationId,
      event.id,
      event.materialChangeVersion,
    );
    const actor = reserveCaptureCommandActor(
      'CALENDAR_AUTOMATION',
      'PLAN',
      'CALENDAR',
      null,
      null,
      event.organizationId,
    );

    const [existing] = await tx
      .select()
      .from(meetingCaptureCommands)
      .where(
        and(
          eq(meetingCaptureCommands.organizationId, event.organizationId),
          eq(meetingCaptureCommands.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1)
      .for('update');
    const replay = resolveCaptureCommandReplay(existing, {
      organizationId: event.organizationId,
      idempotencyKey,
      requestFingerprint,
    });
    if (replay) {
      if (replay.status === 'DEAD_LETTERED') {
        const requeued = requeueDeadLetteredCaptureCommand(replay, now);
        const updated = await tx
          .update(meetingCaptureCommands)
          .set({
            status: requeued.status,
            attemptCount: requeued.attemptCount,
            leaseExpiresAt: requeued.leaseExpiresAt,
            nextRunAt: requeued.nextRunAt,
            processedAt: requeued.processedAt,
            lastErrorCode: requeued.lastErrorCode,
            updatedAt: now,
          })
          .where(
            and(
              eq(meetingCaptureCommands.id, replay.id),
              eq(meetingCaptureCommands.organizationId, replay.organizationId),
              eq(meetingCaptureCommands.status, 'DEAD_LETTERED'),
            ),
          );
        if ((updated.rowCount ?? 0) !== 1) {
          throw new Error('Calendar plan requeue CAS was lost');
        }
      }
      return {
        calendarEventId: event.id,
        commandId: replay.id,
        materialChangeVersion: event.materialChangeVersion,
      };
    }

    const commandId = createId();
    await tx.insert(meetingCaptureCommands).values({
      id: commandId,
      organizationId: event.organizationId,
      calendarEventId: event.id,
      actorKind: actor.actorKind,
      actorMembershipIdSnapshot: actor.actorMembershipIdSnapshot,
      actorUserIdSnapshot: actor.actorUserIdSnapshot,
      type: 'PLAN',
      targetKind: 'CALENDAR',
      status: 'PENDING',
      idempotencyKey,
      requestFingerprint,
      payloadVersion: 1,
      requestPayload: payload,
      nextRunAt: now,
    });

    return {
      calendarEventId: event.id,
      commandId,
      materialChangeVersion: event.materialChangeVersion,
    };
  }

  async cancelProviderEvent(
    input: ProviderEventCancellationInput,
  ): Promise<CalendarCancellationResult | null> {
    this.assertIdentity(input);
    return this.drizzle.db.transaction(async (tx) => {
      const [event] = await tx
        .select()
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, input.userId),
            eq(calendarEvents.organizationId, input.organizationId),
            eq(calendarEvents.provider, input.provider),
            eq(calendarEvents.externalEventId, input.externalEventId),
          ),
        )
        .limit(1)
        .for('update');
      if (!event) return null;
      return this.tombstoneAndReserve(tx, event, input.reason, input.now ?? new Date());
    });
  }

  async cancelProviderEvents(
    input: CalendarCancellationInput,
  ): Promise<CalendarCancellationResult[]> {
    this.assertIdentity(input);
    return this.drizzle.db.transaction(async (tx) => {
      const events = await tx
        .select()
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, input.userId),
            eq(calendarEvents.organizationId, input.organizationId),
            eq(calendarEvents.provider, input.provider),
          ),
        )
        .for('update');

      const results: CalendarCancellationResult[] = [];
      const now = input.now ?? new Date();
      for (const event of events) {
        results.push(await this.tombstoneAndReserve(tx, event, input.reason, now));
      }
      return results;
    });
  }

  /** Tombstones the given provider events (e.g. a removed CalDAV calendar's events). */
  async cancelProviderEventsByExternalIds(
    input: CalendarCancellationInput & { externalEventIds: string[] },
  ): Promise<CalendarCancellationResult[]> {
    this.assertIdentity(input);
    if (input.externalEventIds.length === 0) return [];
    return this.drizzle.db.transaction(async (tx) => {
      const events = await tx
        .select()
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, input.userId),
            eq(calendarEvents.organizationId, input.organizationId),
            eq(calendarEvents.provider, input.provider),
            inArray(calendarEvents.externalEventId, input.externalEventIds),
          ),
        )
        .for('update');

      const results: CalendarCancellationResult[] = [];
      const now = input.now ?? new Date();
      for (const event of events) {
        results.push(await this.tombstoneAndReserve(tx, event, input.reason, now));
      }
      return results;
    });
  }

  async claimNextCancellation(
    now: Date,
    leaseDurationMs: number,
  ): Promise<ClaimedCalendarCancellation | null> {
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
            eq(meetingCaptureCommands.type, 'CANCEL'),
            eq(meetingCaptureCommands.targetKind, 'CALENDAR'),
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
            eq(meetingCaptureCommands.type, 'CANCEL'),
            eq(meetingCaptureCommands.targetKind, 'CALENDAR'),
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
      if (!command?.calendarEventId) return null;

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
      if ((updated.rowCount ?? 0) !== 1) {
        throw new Error('Calendar cancellation command lease CAS was lost');
      }
      const materialChangeVersion = command.requestPayload.materialChangeVersion;
      if (!Number.isInteger(materialChangeVersion) || Number(materialChangeVersion) < 1) {
        throw new Error('Calendar cancellation command has an invalid material version');
      }
      return {
        commandId: command.id,
        organizationId: command.organizationId,
        calendarEventId: command.calendarEventId,
        materialChangeVersion: Number(materialChangeVersion),
        leaseGeneration: leased.leaseGeneration,
      };
    });
  }

  async completeCancellation(claim: ClaimedCalendarCancellation, now: Date): Promise<void> {
    await this.finishCancellation(claim, now, null);
  }

  async retryCancellation(
    claim: ClaimedCalendarCancellation,
    now: Date,
    nextRunAt: Date,
  ): Promise<void> {
    await this.finishCancellation(claim, now, nextRunAt);
  }

  private async tombstoneAndReserve(
    tx: Transaction,
    event: typeof calendarEvents.$inferSelect,
    reason: CalendarCancellationReason,
    now: Date,
  ): Promise<CalendarCancellationResult> {
    const alreadyTombstoned =
      event.eventStatus?.trim().toLowerCase() === 'cancelled' &&
      event.isDismissed &&
      Boolean(event.materialChangedAt) &&
      event.materialChangeVersion > 0;
    const materialChangeVersion = alreadyTombstoned
      ? event.materialChangeVersion
      : event.materialChangeVersion + 1;

    if (!alreadyTombstoned) {
      const updated = await tx
        .update(calendarEvents)
        .set({
          eventStatus: 'cancelled',
          isDismissed: true,
          materialChangedAt: now,
          materialChangeVersion: sql`${calendarEvents.materialChangeVersion} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(calendarEvents.id, event.id),
            eq(calendarEvents.organizationId, event.organizationId),
            eq(calendarEvents.userId, event.userId),
            eq(calendarEvents.materialChangeVersion, event.materialChangeVersion),
          ),
        );
      if ((updated.rowCount ?? 0) !== 1) {
        throw new Error('Calendar cancellation lost its tenant-scoped version fence');
      }
    }

    const reasonCodeBySource: Record<CalendarCancellationReason, 'SCHEDULE_CHANGED'> = {
      PROVIDER_CANCELLED: 'SCHEDULE_CHANGED',
      INTEGRATION_DISCONNECTED: 'SCHEDULE_CHANGED',
    };
    const payload = {
      materialChangeVersion,
      // The durable desired state is identical for provider deletion and an
      // integration disconnect. One canonical reason lets those races replay
      // the same command instead of conflicting or dispatching twice.
      reasonCode: reasonCodeBySource[reason],
    } as const;
    const target = { kind: 'CALENDAR' as const, calendarEventId: event.id };
    const requestFingerprint = captureCommandFingerprint({
      type: 'CANCEL',
      target,
      payloadVersion: 1,
      payload,
    });
    const idempotencyKey = cancellationIdempotencyKey(
      event.organizationId,
      event.id,
      materialChangeVersion,
    );
    const actor = reserveCaptureCommandActor(
      'CALENDAR_AUTOMATION',
      'CANCEL',
      'CALENDAR',
      null,
      null,
      event.organizationId,
    );

    const [existing] = await tx
      .select()
      .from(meetingCaptureCommands)
      .where(
        and(
          eq(meetingCaptureCommands.organizationId, event.organizationId),
          eq(meetingCaptureCommands.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    const replay = resolveCaptureCommandReplay(existing, {
      organizationId: event.organizationId,
      idempotencyKey,
      requestFingerprint,
    });
    if (replay) {
      return {
        calendarEventId: event.id,
        commandId: replay.id,
        materialChangeVersion,
        tombstoned: !alreadyTombstoned,
      };
    }

    const commandId = createId();
    await tx.insert(meetingCaptureCommands).values({
      id: commandId,
      organizationId: event.organizationId,
      calendarEventId: event.id,
      actorKind: actor.actorKind,
      actorMembershipIdSnapshot: actor.actorMembershipIdSnapshot,
      actorUserIdSnapshot: actor.actorUserIdSnapshot,
      type: 'CANCEL',
      targetKind: 'CALENDAR',
      status: 'PENDING',
      idempotencyKey,
      requestFingerprint,
      payloadVersion: 1,
      requestPayload: payload,
      nextRunAt: now,
    });

    return {
      calendarEventId: event.id,
      commandId,
      materialChangeVersion,
      tombstoned: !alreadyTombstoned,
    };
  }

  private assertIdentity(input: { userId: string; organizationId: string }): void {
    if (!input.userId.trim() || !input.organizationId.trim()) {
      throw new Error('Calendar cancellation requires user and organization identity');
    }
  }

  private async finishCancellation(
    claim: ClaimedCalendarCancellation,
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
      if (!command) throw new Error('Calendar cancellation command no longer exists');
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
      if ((updated.rowCount ?? 0) !== 1) {
        throw new Error('Calendar cancellation command completion CAS was lost');
      }
    });
  }
}
