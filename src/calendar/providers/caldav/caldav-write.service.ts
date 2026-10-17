import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  DrizzleService,
  caldavAccounts,
  caldavCalendars,
  calendarEvents,
  type CaldavAccount,
  type CaldavCalendar,
  type CalendarEvent,
} from '../../../database';
import { CaldavAuthError, CaldavClient, CaldavWriteError } from './caldav-client';
import { CaldavCredentialsClient } from './caldav-credentials.client';
import {
  applyCaldavEventChanges,
  buildCaldavEventIcs,
  caldavObjectIsRecurring,
  type CaldavEventChanges,
} from './caldav-ics.builder';
import { caldavSeriesId, caldavUidFromExternalEventId } from './caldav-ics.mapper';
import { CaldavSyncService } from './caldav-sync.service';
import { caldavEditRefusal, type WritableCaldavCalendar } from './caldav-write-target';

export type CaldavWriteFailureCode =
  | 'not_found'
  | 'read_only'
  | 'needs_reauth'
  | 'conflict'
  | 'recurring'
  | 'failed';

export interface CaldavWrittenEvent {
  calendarEventId: string | null;
  externalEventId: string;
  calendar: { id: string; name: string };
  title: string;
  startTime: string;
  endTime: string;
  location: string | null;
  description: string | null;
  attendees: string[];
}

export type CaldavWriteResult =
  | { ok: true; event: CaldavWrittenEvent }
  | { ok: false; code: CaldavWriteFailureCode; error: string };

export interface CaldavCreateEventInput {
  calendarId: string;
  title: string;
  startTime: string;
  endTime: string;
  timeZone?: string | null;
  description?: string | null;
  location?: string | null;
  attendees?: string[];
}

export interface CaldavEventChangeInput {
  title?: string;
  startTime?: string;
  endTime?: string;
  timeZone?: string | null;
  description?: string | null;
  location?: string | null;
  attendees?: string[];
}

interface CalendarTarget {
  calendar: CaldavCalendar;
  account: CaldavAccount;
}

function calendarName(calendar: CaldavCalendar): string {
  return calendar.displayName?.trim() || 'Calendar';
}

function failure(code: CaldavWriteFailureCode, error: string): CaldavWriteResult {
  return { ok: false, code, error };
}

/**
 * Creates, updates and deletes events on CalDAV calendars (iCloud, Fastmail,
 * Nextcloud…) for confirmed chat actions, then mirrors the result into
 * calendar_events immediately.
 */
@Injectable()
export class CaldavWriteService {
  private readonly logger = new Logger(CaldavWriteService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly credentials: CaldavCredentialsClient,
    private readonly caldavSync: CaldavSyncService,
  ) {}

  /** Synced, writable calendars on active accounts. */
  async listWritableCalendars(userId: string): Promise<WritableCaldavCalendar[]> {
    const rows = await this.drizzle.db
      .select({ calendar: caldavCalendars })
      .from(caldavCalendars)
      .innerJoin(caldavAccounts, eq(caldavAccounts.id, caldavCalendars.accountId))
      .where(
        and(
          eq(caldavCalendars.userId, userId),
          eq(caldavCalendars.syncEnabled, true),
          eq(caldavCalendars.readOnly, false),
          eq(caldavAccounts.status, 'active'),
        ),
      );
    return rows.map(({ calendar }) => ({
      id: calendar.id,
      accountId: calendar.accountId,
      name: calendarName(calendar),
      isDefaultForWrites: calendar.isDefaultForWrites,
      timezone: calendar.timezone,
    }));
  }

  private async loadTarget(userId: string, calendarId: string): Promise<CalendarTarget | null> {
    const [row] = await this.drizzle.db
      .select({ calendar: caldavCalendars, account: caldavAccounts })
      .from(caldavCalendars)
      .innerJoin(caldavAccounts, eq(caldavAccounts.id, caldavCalendars.accountId))
      .where(and(eq(caldavCalendars.id, calendarId), eq(caldavCalendars.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  private async clientFor(userId: string, account: CaldavAccount): Promise<CaldavClient | null> {
    const [credential] = await this.credentials.getAccounts(userId, account.id);
    if (!credential || credential.id !== account.id) return null;
    return new CaldavClient({ username: credential.username, password: credential.password });
  }

  private organizerFor(account: CaldavAccount) {
    const email = [account.email, account.username].find((value) => value?.includes('@'));
    return email ? { email, name: account.displayName } : null;
  }

  private async handleError(error: unknown, account: CaldavAccount): Promise<CaldavWriteResult> {
    if (error instanceof CaldavAuthError) {
      if (error.status === 401) {
        await this.drizzle.db
          .update(caldavAccounts)
          .set({
            status: 'needs_reauth',
            lastError: 'CalDAV server rejected the account credentials (401)',
          })
          .where(eq(caldavAccounts.id, account.id));
        return failure(
          'needs_reauth',
          'Your calendar account needs to be reconnected (the server rejected the password).',
        );
      }
      return failure(
        'read_only',
        'The calendar server refused the change. The calendar may be read-only.',
      );
    }
    if (error instanceof CaldavWriteError) {
      if (error.status === 412) {
        return failure(
          'conflict',
          'The event changed on the calendar server since it was loaded. Please try again.',
        );
      }
      if (error.status === 403) {
        return failure(
          'read_only',
          'The calendar server refused the change. The calendar may be read-only.',
        );
      }
      return failure('failed', `The calendar server rejected the change (${error.status}).`);
    }
    this.logger.warn(
      `CalDAV write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return failure('failed', 'The calendar server could not be reached. Please try again.');
  }

  private async eventRowId(
    userId: string,
    organizationId: string,
    externalEventId: string,
  ): Promise<string | null> {
    const [row] = await this.drizzle.db
      .select({ id: calendarEvents.id })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          eq(calendarEvents.organizationId, organizationId),
          eq(calendarEvents.provider, 'caldav'),
          eq(calendarEvents.externalEventId, externalEventId),
        ),
      )
      .limit(1);
    return row?.id ?? null;
  }

  async createEvent(
    userId: string,
    organizationId: string,
    input: CaldavCreateEventInput,
  ): Promise<CaldavWriteResult> {
    const target = await this.loadTarget(userId, input.calendarId);
    if (!target) return failure('not_found', 'That calendar is no longer connected.');
    const { calendar, account } = target;
    if (calendar.readOnly) return failure('read_only', `${calendarName(calendar)} is read-only.`);
    if (account.status !== 'active') {
      return failure('needs_reauth', 'Your calendar account needs to be reconnected.');
    }

    const uid = `${randomUUID()}@collabute.ai`;
    const attendees = (input.attendees ?? []).map((email) => ({ email }));
    const ics = buildCaldavEventIcs({
      uid,
      title: input.title,
      start: new Date(input.startTime),
      end: new Date(input.endTime),
      timeZone: input.timeZone ?? calendar.timezone,
      description: input.description,
      location: input.location,
      organizer: this.organizerFor(account),
      attendees,
    });

    try {
      const client = await this.clientFor(userId, account);
      if (!client) return failure('needs_reauth', 'Your calendar account needs to be reconnected.');
      await client.createObject(calendar.url, `${encodeURIComponent(uid)}.ics`, ics);
    } catch (error) {
      return this.handleError(error, account);
    }

    await this.mirror(userId, organizationId, target, uid, ics);
    const externalEventId = caldavSeriesId(calendar.id, uid);
    return {
      ok: true,
      event: {
        calendarEventId: await this.eventRowId(userId, organizationId, externalEventId),
        externalEventId,
        calendar: { id: calendar.id, name: calendarName(calendar) },
        title: input.title,
        startTime: new Date(input.startTime).toISOString(),
        endTime: new Date(input.endTime).toISOString(),
        location: input.location ?? null,
        description: input.description ?? null,
        attendees: attendees.map((attendee) => attendee.email.toLowerCase()),
      },
    };
  }

  async updateEvent(
    userId: string,
    organizationId: string,
    input: { event: CalendarEvent; changes: CaldavEventChangeInput; applyToSeries?: boolean },
  ): Promise<CaldavWriteResult> {
    const { event, changes } = input;
    const refusal = caldavEditRefusal(event, {
      changesTime: changes.startTime !== undefined || changes.endTime !== undefined,
      applyToSeries: Boolean(input.applyToSeries),
    });
    if (refusal) return failure('recurring', refusal);

    const located = await this.locate(userId, event);
    if (!located.ok) return located.result;
    const { target, client, uid } = located;
    const { calendar, account } = target;

    try {
      const object = await client.findObjectByUid(calendar.url, uid);
      if (!object)
        return failure('not_found', 'That event no longer exists on the calendar server.');
      if (!event.recurringEventId && caldavObjectIsRecurring(object.data, uid)) {
        const recurringRefusal = caldavEditRefusal(
          { recurringEventId: caldavSeriesId(calendar.id, uid) },
          {
            changesTime: changes.startTime !== undefined || changes.endTime !== undefined,
            applyToSeries: Boolean(input.applyToSeries),
          },
        );
        if (recurringRefusal) return failure('recurring', recurringRefusal);
      }
      const builderChanges: CaldavEventChanges = {
        title: changes.title,
        start: changes.startTime ? new Date(changes.startTime) : undefined,
        end: changes.endTime ? new Date(changes.endTime) : undefined,
        timeZone: changes.timeZone ?? calendar.timezone,
        description: changes.description,
        location: changes.location,
        attendees: changes.attendees?.map((email) => ({ email })),
      };
      const data = applyCaldavEventChanges(object.data, uid, builderChanges, {
        organizer: this.organizerFor(account),
      });
      await client.updateObject({ url: object.url, etag: object.etag, data });
      await this.mirror(userId, organizationId, target, uid, data);
    } catch (error) {
      return this.handleError(error, account);
    }

    const [refreshed] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.id, event.id), eq(calendarEvents.userId, userId)))
      .limit(1);
    const current = refreshed ?? event;
    return {
      ok: true,
      event: {
        calendarEventId: current.id,
        externalEventId: current.externalEventId,
        calendar: { id: calendar.id, name: calendarName(calendar) },
        title: current.title,
        startTime: current.startTime.toISOString(),
        endTime: current.endTime.toISOString(),
        location: current.location,
        description: current.description,
        attendees: current.attendees ?? [],
      },
    };
  }

  async deleteEvent(
    userId: string,
    organizationId: string,
    input: { event: CalendarEvent; applyToSeries?: boolean },
  ): Promise<CaldavWriteResult> {
    const { event } = input;
    const refusal = caldavEditRefusal(event, {
      changesTime: false,
      applyToSeries: Boolean(input.applyToSeries),
      deleting: true,
    });
    if (refusal) return failure('recurring', refusal);

    const located = await this.locate(userId, event);
    if (!located.ok) return located.result;
    const { target, client, uid } = located;

    try {
      const object = await client.findObjectByUid(target.calendar.url, uid);
      if (object) {
        if (
          !event.recurringEventId &&
          caldavObjectIsRecurring(object.data, uid) &&
          !input.applyToSeries
        ) {
          return failure(
            'recurring',
            'This event repeats. I can only delete the whole series. Ask me to delete the series if that’s what you want.',
          );
        }
        await client.deleteObject({ url: object.url, etag: object.etag });
      }
      await this.mirror(userId, organizationId, target, uid, null);
    } catch (error) {
      return this.handleError(error, target.account);
    }

    return {
      ok: true,
      event: {
        calendarEventId: event.id,
        externalEventId: event.externalEventId,
        calendar: { id: target.calendar.id, name: calendarName(target.calendar) },
        title: event.title,
        startTime: event.startTime.toISOString(),
        endTime: event.endTime.toISOString(),
        location: event.location,
        description: event.description,
        attendees: event.attendees ?? [],
      },
    };
  }

  private async locate(
    userId: string,
    event: CalendarEvent,
  ): Promise<
    | { ok: true; target: CalendarTarget; client: CaldavClient; uid: string }
    | { ok: false; result: CaldavWriteResult }
  > {
    if (event.provider !== 'caldav') {
      return { ok: false, result: failure('not_found', 'That is not a CalDAV calendar event.') };
    }
    const target = await this.loadTarget(userId, event.externalCalendarId);
    if (!target) {
      return {
        ok: false,
        result: failure('not_found', 'The calendar for that event is no longer connected.'),
      };
    }
    if (target.calendar.readOnly) {
      return {
        ok: false,
        result: failure('read_only', `${calendarName(target.calendar)} is read-only.`),
      };
    }
    if (target.account.status !== 'active') {
      return {
        ok: false,
        result: failure('needs_reauth', 'Your calendar account needs to be reconnected.'),
      };
    }
    const uid = caldavUidFromExternalEventId(event.externalEventId, target.calendar.id);
    if (!uid) return { ok: false, result: failure('not_found', 'That event could not be found.') };
    try {
      const client = await this.clientFor(userId, target.account);
      if (!client) {
        return {
          ok: false,
          result: failure('needs_reauth', 'Your calendar account needs to be reconnected.'),
        };
      }
      return { ok: true, target, client, uid };
    } catch (error) {
      return { ok: false, result: await this.handleError(error, target.account) };
    }
  }

  private async mirror(
    userId: string,
    organizationId: string,
    target: CalendarTarget,
    uid: string,
    ics: string | null,
  ): Promise<void> {
    try {
      await this.caldavSync.applyWrittenObject({
        userId,
        organizationId,
        calendar: target.calendar,
        account: target.account,
        uid,
        ics,
      });
    } catch (error) {
      // The write succeeded; the next poll reconciles calendar_events.
      this.logger.warn(
        `CalDAV write mirror failed for calendar ${target.calendar.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
