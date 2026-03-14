import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and, gte, lte, sql } from 'drizzle-orm';
import {
  DrizzleService,
  calendarEvents,
  calendarSyncState,
  type CalendarEvent,
} from '../database';
import type {
  CalendarAttendeeProfile,
  GoogleCalendarEvent,
  GoogleCalendarListResponse,
  SyncResult,
  CreateCalendarEventPayload,
  UpdateCalendarEventPayload,
} from './calendar.types';

@Injectable()
export class CalendarSyncService {
  private readonly logger = new Logger(CalendarSyncService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Gets an access token from the gateway for a user via direct Google OAuth
   */
  private async getAccessToken(userId: string): Promise<string | null> {
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const internalKey = this.configService.get('INTERNAL_SERVICE_KEY');

    if (!gatewayUrl || !internalKey) {
      this.logger.error(
        'API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured',
      );
      return null;
    }

    try {
      // Use direct Google OAuth endpoint
      const response = await fetch(
        `${gatewayUrl}/api/google-oauth/access-token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-key': internalKey,
          },
          body: JSON.stringify({ userId }),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Gateway error for user ${userId}: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const data = (await response.json()) as {
        accessToken: string | null;
        error?: string;
      };

      if (!data.accessToken) {
        if (data.error === 'not_connected') {
          this.logger.debug(`No calendar connection for user ${userId}`);
        } else {
          this.logger.warn(
            `No access token for user ${userId}: ${data.error ?? 'unknown'}`,
          );
        }
        return null;
      }

      return data.accessToken;
    } catch (error) {
      this.logger.error(
        `Failed to get access token for user ${userId}:`,
        error,
      );
      return null;
    }
  }

  /**
   * Syncs calendar events for a user
   */
  async syncUserCalendar(
    userId: string,
    organizationId?: string,
  ): Promise<SyncResult> {
    const result: SyncResult = {
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
    };

    const accessToken = await this.getAccessToken(userId);
    if (!accessToken) {
      result.errors.push('No valid access token');
      return result;
    }

    try {
      // Get sync state
      const syncState = await this.drizzle.db
        .select()
        .from(calendarSyncState)
        .where(eq(calendarSyncState.userId, userId))
        .limit(1);

      const existingSyncToken = syncState[0]?.syncToken;

      // Fetch events from Google Calendar
      const events = await this.fetchGoogleCalendarEvents(
        accessToken,
        existingSyncToken ?? undefined,
      );

      // Process each event
      for (const event of events.items) {
        try {
          await this.upsertCalendarEvent(userId, organizationId, event);
          result.synced++;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : 'Unknown error';
          result.errors.push(`Failed to process event ${event.id}: ${message}`);
        }
      }

      // Update sync state
      const now = new Date();
      const nextSync = new Date(now.getTime() + 2 * 60 * 60 * 1000); // 2 hours

      if (syncState.length) {
        await this.drizzle.db
          .update(calendarSyncState)
          .set({
            organizationId: organizationId ?? null,
            syncToken: events.nextSyncToken ?? null,
            lastSyncAt: now,
            nextSyncAt: nextSync,
            lastError: result.errors.length ? result.errors.join('; ') : null,
            consecutiveErrors: result.errors.length ? '1' : '0',
          })
          .where(eq(calendarSyncState.userId, userId));
      } else {
        await this.drizzle.db.insert(calendarSyncState).values({
          userId,
          organizationId: organizationId ?? null,
          syncToken: events.nextSyncToken ?? null,
          lastSyncAt: now,
          nextSyncAt: nextSync,
        });
      }

      this.logger.log(
        `Synced ${result.synced} events for user ${userId} (created: ${result.created}, updated: ${result.updated})`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      result.errors.push(message);
      this.logger.error(`Calendar sync failed for user ${userId}: ${message}`);

      // Update error state
      await this.drizzle.db
        .update(calendarSyncState)
        .set({
          lastError: message,
          consecutiveErrors: sql`COALESCE(${calendarSyncState.consecutiveErrors}::int, 0) + 1`,
        })
        .where(eq(calendarSyncState.userId, userId));
    }

    return result;
  }

  /**
   * Fetches events from Google Calendar API
   */
  private async fetchGoogleCalendarEvents(
    accessToken: string,
    syncToken?: string,
  ): Promise<GoogleCalendarListResponse> {
    const url = new URL(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events',
    );

    if (syncToken) {
      // Incremental sync
      url.searchParams.set('syncToken', syncToken);
    } else {
      // Full sync - only get events from now to 7 days in the future
      const now = new Date();
      const oneWeekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

      url.searchParams.set('timeMin', now.toISOString());
      url.searchParams.set('timeMax', oneWeekLater.toISOString());
      url.searchParams.set('singleEvents', 'true');
      url.searchParams.set('orderBy', 'startTime');
    }

    url.searchParams.set('maxResults', '100');

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();

      // Handle 410 Gone - sync token expired, need full sync
      if (response.status === 410) {
        this.logger.warn('Sync token expired, performing full sync');
        return this.fetchGoogleCalendarEvents(accessToken);
      }

      throw new Error(
        `Google Calendar API error: ${response.status} - ${errorText}`,
      );
    }

    return response.json() as Promise<GoogleCalendarListResponse>;
  }

  /**
   * Upserts a calendar event in the database
   */
  private async upsertCalendarEvent(
    userId: string,
    organizationId: string | undefined,
    event: GoogleCalendarEvent,
  ): Promise<void> {
    // Skip cancelled events
    if (event.status === 'cancelled') {
      await this.drizzle.db
        .delete(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, userId),
            eq(calendarEvents.googleEventId, event.id),
          ),
        );
      return;
    }

    // Parse start and end times
    const startTime = event.start.dateTime
      ? new Date(event.start.dateTime)
      : event.start.date
        ? new Date(event.start.date)
        : null;

    const endTime = event.end.dateTime
      ? new Date(event.end.dateTime)
      : event.end.date
        ? new Date(event.end.date)
        : null;

    if (!startTime || !endTime) {
      this.logger.warn(`Event ${event.id} has no valid start/end time`);
      return;
    }

    // Extract meeting URL
    const meetingUrl = this.extractMeetingUrl(event);

    // Extract attendee emails
    const attendees = event.attendees?.map((a) => a.email) ?? [];

    // Keep attendee profile shape stable without Contacts/People API scope.
    const attendeeProfiles = this.buildAttendeeProfiles(event.attendees);

    // Check if event already exists
    const existing = await this.drizzle.db
      .select({ id: calendarEvents.id })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          eq(calendarEvents.googleEventId, event.id),
        ),
      )
      .limit(1);

    const baseEventData = {
      googleEventId: event.id,
      googleCalendarId: 'primary',
      title: event.summary || 'Untitled Event',
      description: event.description ?? null,
      startTime,
      endTime,
      meetingUrl,
      attendees,
      location: event.location ?? null,
      lastSyncedAt: new Date(),
      organizationId: organizationId ?? null,
    };

    const eventDataWithProfiles = {
      ...baseEventData,
      attendeeProfiles,
    };

    if (existing.length) {
      try {
        await this.drizzle.db
          .update(calendarEvents)
          .set(eventDataWithProfiles)
          .where(eq(calendarEvents.id, existing[0].id));
      } catch (error) {
        if (!this.isMissingAttendeeProfilesColumn(error)) {
          throw error;
        }

        this.logger.warn(
          'calendar_events.attendee_profiles is missing; saving events without attendee profile enrichment.',
        );

        await this.drizzle.db
          .update(calendarEvents)
          .set(baseEventData)
          .where(eq(calendarEvents.id, existing[0].id));
      }
    } else {
      try {
        await this.drizzle.db.insert(calendarEvents).values({
          ...eventDataWithProfiles,
          userId,
        });
      } catch (error) {
        if (!this.isMissingAttendeeProfilesColumn(error)) {
          throw error;
        }

        this.logger.warn(
          'calendar_events.attendee_profiles is missing; saving events without attendee profile enrichment.',
        );

        await this.drizzle.db.insert(calendarEvents).values({
          ...baseEventData,
          userId,
        });
      }
    }
  }

  private isMissingAttendeeProfilesColumn(error: unknown): boolean {
    const message =
      error instanceof Error
        ? error.message.toLowerCase()
        : String(error).toLowerCase();

    return message.includes('attendee_profiles') && message.includes('column');
  }

  private buildAttendeeProfiles(
    attendees: GoogleCalendarEvent['attendees'],
  ): CalendarAttendeeProfile[] {
    if (!attendees || attendees.length === 0) return [];

    return attendees
      .map((attendee) => ({
        email: attendee.email?.trim().toLowerCase() ?? '',
        displayName: attendee.displayName?.trim() || null,
        avatarUrl: null,
      }))
      .filter((attendee) => attendee.email.length > 0);
  }

  /**
   * Extracts meeting URL from event (Google Meet, Zoom, etc.)
   */
  private extractMeetingUrl(event: GoogleCalendarEvent): string | null {
    // Check for Google Meet link
    if (event.hangoutLink) {
      return event.hangoutLink;
    }

    // Check conference data entry points
    if (event.conferenceData?.entryPoints) {
      const videoEntry = event.conferenceData.entryPoints.find(
        (ep) => ep.entryPointType === 'video',
      );
      if (videoEntry?.uri) {
        return videoEntry.uri;
      }
    }

    // Check location for Zoom/Teams links
    if (event.location) {
      const urlMatch = event.location.match(
        /https?:\/\/([\w.-]+\.)?zoom\.us\/[^\s]+|https?:\/\/teams\.microsoft\.com\/[^\s]+/i,
      );
      if (urlMatch) {
        return urlMatch[0];
      }
    }

    // Check description for meeting links
    if (event.description) {
      const urlMatch = event.description.match(
        /https?:\/\/([\w.-]+\.)?zoom\.us\/j\/[^\s<"]+|https?:\/\/meet\.google\.com\/[^\s<"]+|https?:\/\/teams\.microsoft\.com\/[^\s<"]+/i,
      );
      if (urlMatch) {
        return urlMatch[0];
      }
    }

    return null;
  }

  /**
   * Gets upcoming events for a user
   */
  async getUpcomingEvents(
    userId: string,
    minutesAhead: number = 60,
  ): Promise<CalendarEvent[]> {
    // Validate minutesAhead is a positive number, default to 60 if invalid
    const validMinutes =
      typeof minutesAhead === 'number' &&
      !isNaN(minutesAhead) &&
      minutesAhead > 0
        ? minutesAhead
        : 60;

    const now = new Date();
    const cutoff = new Date(now.getTime() + validMinutes * 60 * 1000);

    const events = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          gte(calendarEvents.startTime, now),
          lte(calendarEvents.startTime, cutoff),
          eq(calendarEvents.isDismissed, false),
        ),
      )
      .orderBy(calendarEvents.startTime);

    this.logger.debug(
      `Found ${events.length} upcoming events for user ${userId} (next ${validMinutes} minutes)`,
    );

    return events;
  }

  /**
   * Forces a full calendar sync by clearing the sync token
   */
  async forceFullSync(userId: string): Promise<void> {
    await this.drizzle.db
      .update(calendarSyncState)
      .set({ syncToken: null })
      .where(eq(calendarSyncState.userId, userId));

    this.logger.log(
      `Cleared sync token for user ${userId}, next sync will be full`,
    );
  }

  /**
   * Gets users who need calendar sync
   */
  async getUsersNeedingSync(): Promise<
    Array<{ userId: string; organizationId: string | null }>
  > {
    const now = new Date();

    const users = await this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        organizationId: calendarSyncState.organizationId,
      })
      .from(calendarSyncState)
      .where(lte(calendarSyncState.nextSyncAt, now));

    return users;
  }

  /**
   * Marks an event as dismissed
   */
  async dismissEvent(eventId: string, userId: string): Promise<boolean> {
    const result = await this.drizzle.db
      .update(calendarEvents)
      .set({ isDismissed: true })
      .where(
        and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)),
      );

    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Gets calendar events for a specific date (includes past and future events for that day)
   */
  async getEventsForDate(
    userId: string,
    date?: Date,
  ): Promise<CalendarEvent[]> {
    // Validate date or use current date
    const targetDate = date && !isNaN(date.getTime()) ? date : new Date();

    // Create start and end of day boundaries
    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);

    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);

    const events = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          gte(calendarEvents.startTime, startOfDay),
          lte(calendarEvents.startTime, endOfDay),
        ),
      )
      .orderBy(calendarEvents.startTime);

    this.logger.debug(
      `Found ${events.length} events for user ${userId} on ${targetDate.toDateString()}`,
    );

    return events;
  }

  /**
   * Creates a calendar event in Google Calendar via API
   */
  async createEvent(
    userId: string,
    payload: CreateCalendarEventPayload,
  ): Promise<GoogleCalendarEvent | null> {
    const accessToken = await this.getAccessToken(userId);
    if (!accessToken) {
      this.logger.warn(
        `No access token for user ${userId}, cannot create event`,
      );
      return null;
    }

    const startDate = new Date(payload.startTime);
    const endDate = new Date(payload.endTime);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      this.logger.error('Invalid start or end time for calendar event');
      return null;
    }

    const timeZone = 'UTC';
    const body = {
      summary: payload.title,
      description: payload.description ?? undefined,
      location: payload.location ?? undefined,
      start: {
        dateTime: startDate.toISOString(),
        timeZone,
      },
      end: {
        dateTime: endDate.toISOString(),
        timeZone,
      },
      attendees:
        payload.attendees?.length && payload.attendees.length > 0
          ? payload.attendees
              .map((email) => ({ email: email.trim() }))
              .filter((a) => a.email)
          : undefined,
    };

    try {
      const response = await fetch(
        'https://www.googleapis.com/calendar/v3/calendars/primary/events',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Google Calendar create event failed: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const created = (await response.json()) as GoogleCalendarEvent;
      this.logger.log(
        `Created calendar event ${created.id} for user ${userId}`,
      );
      return created;
    } catch (error) {
      this.logger.error(`Failed to create calendar event: ${error}`);
      return null;
    }
  }

  /**
   * Updates a calendar event in Google Calendar via API
   */
  async updateEvent(
    userId: string,
    googleEventId: string,
    payload: UpdateCalendarEventPayload,
  ): Promise<GoogleCalendarEvent | null> {
    const accessToken = await this.getAccessToken(userId);
    if (!accessToken) {
      this.logger.warn(
        `No access token for user ${userId}, cannot update event`,
      );
      return null;
    }

    const body: Record<string, unknown> = {};
    if (payload.title !== undefined) body.summary = payload.title;
    if (payload.description !== undefined)
      body.description = payload.description;
    if (payload.location !== undefined) body.location = payload.location;
    if (payload.startTime !== undefined) {
      const startDate = new Date(payload.startTime);
      if (!isNaN(startDate.getTime())) {
        body.start = { dateTime: startDate.toISOString(), timeZone: 'UTC' };
      }
    }
    if (payload.endTime !== undefined) {
      const endDate = new Date(payload.endTime);
      if (!isNaN(endDate.getTime())) {
        body.end = { dateTime: endDate.toISOString(), timeZone: 'UTC' };
      }
    }
    if (payload.attendees !== undefined) {
      body.attendees =
        payload.attendees.length > 0
          ? payload.attendees
              .map((email) => ({ email: email.trim() }))
              .filter((a) => a.email)
          : [];
    }

    if (Object.keys(body).length === 0) {
      this.logger.warn('No valid fields to update');
      return null;
    }

    try {
      const response = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(googleEventId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Google Calendar update event failed: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const updated = (await response.json()) as GoogleCalendarEvent;
      this.logger.log(
        `Updated calendar event ${updated.id} for user ${userId}`,
      );
      return updated;
    } catch (error) {
      this.logger.error(`Failed to update calendar event: ${error}`);
      return null;
    }
  }

  /**
   * Get a calendar event by internal ID (for update flow)
   */
  async getEventById(
    userId: string,
    eventId: string,
  ): Promise<CalendarEvent | null> {
    const [event] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)),
      )
      .limit(1);

    return event ?? null;
  }

  /**
   * Remove all calendar data for a user (called when Google OAuth is disconnected)
   */
  async cleanupUserCalendarData(userId: string): Promise<void> {
    await this.drizzle.db
      .delete(calendarEvents)
      .where(eq(calendarEvents.userId, userId));

    await this.drizzle.db
      .delete(calendarSyncState)
      .where(eq(calendarSyncState.userId, userId));

    this.logger.log(`Cleaned up calendar data for user ${userId}`);
  }
}
