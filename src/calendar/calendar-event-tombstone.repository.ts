import { Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { type CalendarProvider, DrizzleService, calendarEvents } from '../database';
import type { Database } from '../database/drizzle.service';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface CalendarEventTombstoneResult {
  calendarEventId: string;
  materialChangeVersion: number;
  tombstoned: boolean;
}

interface CalendarTombstoneInput {
  userId: string;
  organizationId: string;
  provider: CalendarProvider;
  now?: Date;
}

/**
 * Marks provider-deleted (or disconnected) calendar events as cancelled and
 * dismissed. Rows are kept so a later provider revival can be detected.
 */
@Injectable()
export class CalendarEventTombstoneRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async tombstoneProviderEvent(
    input: CalendarTombstoneInput & { externalEventId: string },
  ): Promise<CalendarEventTombstoneResult | null> {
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
      return this.tombstone(tx, event, input.now ?? new Date());
    });
  }

  async tombstoneProviderEvents(
    input: CalendarTombstoneInput,
  ): Promise<CalendarEventTombstoneResult[]> {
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
        // Lock in a stable order so concurrent batches cannot deadlock.
        .orderBy(asc(calendarEvents.id))
        .for('update');

      const results: CalendarEventTombstoneResult[] = [];
      const now = input.now ?? new Date();
      for (const event of events) {
        results.push(await this.tombstone(tx, event, now));
      }
      return results;
    });
  }

  /** Tombstones the given provider events (e.g. a removed CalDAV calendar's events). */
  async tombstoneProviderEventsByExternalIds(
    input: CalendarTombstoneInput & { externalEventIds: string[] },
  ): Promise<CalendarEventTombstoneResult[]> {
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
        .orderBy(asc(calendarEvents.id))
        .for('update');

      const results: CalendarEventTombstoneResult[] = [];
      const now = input.now ?? new Date();
      for (const event of events) {
        results.push(await this.tombstone(tx, event, now));
      }
      return results;
    });
  }

  private async tombstone(
    tx: Transaction,
    event: typeof calendarEvents.$inferSelect,
    now: Date,
  ): Promise<CalendarEventTombstoneResult> {
    const alreadyTombstoned =
      event.eventStatus?.trim().toLowerCase() === 'cancelled' &&
      event.isDismissed &&
      Boolean(event.materialChangedAt) &&
      event.materialChangeVersion > 0;
    if (alreadyTombstoned) {
      return {
        calendarEventId: event.id,
        materialChangeVersion: event.materialChangeVersion,
        tombstoned: false,
      };
    }

    const materialChangeVersion = event.materialChangeVersion + 1;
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
      throw new Error('Calendar tombstone lost its tenant-scoped version fence');
    }
    return {
      calendarEventId: event.id,
      materialChangeVersion,
      tombstoned: true,
    };
  }

  private assertIdentity(input: { userId: string; organizationId: string }): void {
    if (!input.userId.trim() || !input.organizationId.trim()) {
      throw new Error('Calendar tombstone requires user and organization identity');
    }
  }
}
