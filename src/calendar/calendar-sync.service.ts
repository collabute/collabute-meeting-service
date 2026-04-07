import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, gte, isNotNull, lte, or, sql } from 'drizzle-orm';
import { DrizzleService, calendarEvents, calendarSyncState, type CalendarEvent } from '../database';
import { CALENDAR_FRESHNESS } from './calendar.constants';
import { WebSocketService } from '../websocket/websocket.service';
import type {
  CalendarAttendeeProfile,
  CalendarFreshnessStatus,
  EnsureCalendarFreshOptions,
  GoogleCalendarEvent,
  GoogleCalendarListResponse,
  GoogleCalendarWebhookHeaders,
  SyncResult,
  CreateCalendarEventPayload,
  UpdateCalendarEventPayload,
} from './calendar.types';

type CalendarSyncStateRecord = typeof calendarSyncState.$inferSelect;

@Injectable()
export class CalendarSyncService {
  private readonly logger = new Logger(CalendarSyncService.name);
  private readonly syncPromises = new Map<string, Promise<SyncResult>>();
  private readonly queuedWebhookSyncs = new Set<string>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly configService: ConfigService,
    private readonly wsService: WebSocketService,
  ) {}

  /**
   * Gets an access token from the gateway for a user via direct Google OAuth
   */
  private async getAccessToken(userId: string): Promise<string | null> {
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const internalKey = this.configService.get('INTERNAL_SERVICE_KEY');

    if (!gatewayUrl || !internalKey) {
      this.logger.error('API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured');
      return null;
    }

    try {
      const response = await fetch(`${gatewayUrl}/api/google-oauth/access-token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': internalKey,
        },
        body: JSON.stringify({ userId }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(`Gateway error for user ${userId}: ${response.status} - ${errorText}`);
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
          this.logger.warn(`No access token for user ${userId}: ${data.error ?? 'unknown'}`);
        }
        return null;
      }

      return data.accessToken;
    } catch (error) {
      this.logger.error(`Failed to get access token for user ${userId}:`, error);
      return null;
    }
  }

  private async getSyncState(userId: string): Promise<CalendarSyncStateRecord | null> {
    const [state] = await this.drizzle.db
      .select()
      .from(calendarSyncState)
      .where(eq(calendarSyncState.userId, userId))
      .limit(1);

    return state ?? null;
  }

  private buildFreshnessStatus(
    syncState: CalendarSyncStateRecord | null,
    ensuredFreshAt?: Date | null,
  ): CalendarFreshnessStatus {
    return {
      lastSyncAt: syncState?.lastSyncAt?.toISOString() ?? null,
      lastWebhookAt: syncState?.lastWebhookAt?.toISOString() ?? null,
      watchExpiresAt: syncState?.watchExpiresAt?.toISOString() ?? null,
      watchStatus: syncState?.watchStatus ?? null,
      ensuredFreshAt: ensuredFreshAt?.toISOString() ?? null,
    };
  }

  async getFreshnessStatus(userId: string): Promise<CalendarFreshnessStatus> {
    const syncState = await this.getSyncState(userId);
    return this.buildFreshnessStatus(syncState, null);
  }

  private resolveWebhookAddress(): string | null {
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const appUrl = this.configService.get('APP_URL');
    const baseUrl = gatewayUrl || appUrl;

    if (!baseUrl) return null;

    return `${baseUrl.replace(/\/$/, '')}/api/calendar/webhooks/google`;
  }

  private async updateSyncState(
    userId: string,
    values: Partial<typeof calendarSyncState.$inferInsert>,
  ): Promise<CalendarSyncStateRecord> {
    const existing = await this.getSyncState(userId);

    if (existing) {
      const [updated] = await this.drizzle.db
        .update(calendarSyncState)
        .set(values)
        .where(eq(calendarSyncState.userId, userId))
        .returning();
      return updated;
    }

    const [created] = await this.drizzle.db
      .insert(calendarSyncState)
      .values({
        userId,
        ...values,
      })
      .returning();
    return created;
  }

  private isWatchExpiringSoon(syncState: CalendarSyncStateRecord | null, now = new Date()): boolean {
    if (!syncState?.watchExpiresAt) return true;
    return (
      syncState.watchExpiresAt.getTime() - now.getTime() <= CALENDAR_FRESHNESS.watchRenewalBufferMs
    );
  }

  private async stopGoogleWatch(
    userId: string,
    accessToken?: string | null,
    syncState?: CalendarSyncStateRecord | null,
  ): Promise<void> {
    const state = syncState ?? (await this.getSyncState(userId));
    if (!state?.watchChannelId || !state.watchResourceId) return;

    const token = accessToken ?? (await this.getAccessToken(userId));
    if (!token) {
      this.logger.warn(`Unable to stop Google watch for user ${userId}: missing access token`);
      return;
    }

    try {
      const response = await fetch('https://www.googleapis.com/calendar/v3/channels/stop', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: state.watchChannelId,
          resourceId: state.watchResourceId,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.warn(
          `Google Calendar watch stop failed for user ${userId}: ${response.status} - ${errorText}`,
        );
      }
    } catch (error) {
      this.logger.warn(`Failed to stop Google watch for user ${userId}:`, error);
    }
  }

  async registerGoogleWatch(userId: string, organizationId?: string): Promise<CalendarFreshnessStatus> {
    const accessToken = await this.getAccessToken(userId);
    if (!accessToken) {
      throw new Error('No valid access token');
    }

    const webhookAddress = this.resolveWebhookAddress();
    if (!webhookAddress) {
      throw new Error('Calendar webhook address is not configured');
    }

    const now = new Date();
    const existing = await this.getSyncState(userId);

    if (
      existing?.watchStatus === 'active' &&
      !this.isWatchExpiringSoon(existing, now) &&
      existing.watchChannelId &&
      existing.watchResourceId
    ) {
      return this.buildFreshnessStatus(existing, now);
    }

    if (existing?.watchChannelId && existing.watchResourceId) {
      await this.stopGoogleWatch(userId, accessToken, existing);
    }

    const channelId = randomUUID();
    const verificationToken = `${userId}:${randomUUID()}`;
    const expiration = now.getTime() + CALENDAR_FRESHNESS.webhookTtlSeconds * 1000;

    const response = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events/watch', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: channelId,
        type: 'web_hook',
        address: webhookAddress,
        token: verificationToken,
        expiration,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      await this.updateSyncState(userId, {
        organizationId: organizationId ?? existing?.organizationId ?? null,
        watchStatus: 'error',
        watchLastError: `register_failed:${response.status}:${errorText}`,
      });
      throw new Error(`Google Calendar watch registration failed: ${response.status} - ${errorText}`);
    }

    const payload = (await response.json()) as {
      id: string;
      resourceId: string;
      resourceUri?: string;
      expiration?: string;
    };

    const updated = await this.updateSyncState(userId, {
      organizationId: organizationId ?? existing?.organizationId ?? null,
      watchChannelId: payload.id,
      watchResourceId: payload.resourceId,
      watchResourceUri: payload.resourceUri ?? null,
      watchVerificationToken: verificationToken,
      watchStatus: 'active',
      watchExpiresAt: payload.expiration ? new Date(Number(payload.expiration)) : new Date(expiration),
      watchLastRenewedAt: now,
      watchLastError: null,
    });

    this.logger.log(`Registered Google Calendar watch for user ${userId}`);
    return this.buildFreshnessStatus(updated, now);
  }

  async activateCalendarConnection(
    userId: string,
    organizationId?: string,
  ): Promise<CalendarFreshnessStatus> {
    await this.syncUserCalendar(userId, organizationId);
    return this.registerGoogleWatch(userId, organizationId);
  }

  async ensureFreshCalendar(
    userId: string,
    organizationId: string | undefined,
    options: EnsureCalendarFreshOptions,
  ): Promise<CalendarFreshnessStatus> {
    const now = new Date();
    const syncState = await this.getSyncState(userId);
    const lastSyncAt = syncState?.lastSyncAt?.getTime() ?? 0;
    const isStale = !syncState?.lastSyncAt || now.getTime() - lastSyncAt > options.maxStalenessMs;
    const shouldRenewWatch = options.renewWatch !== false && this.isWatchExpiringSoon(syncState, now);

    if (shouldRenewWatch) {
      try {
        await this.registerGoogleWatch(userId, organizationId);
      } catch (error) {
        this.logger.warn(
          `Watch renewal skipped during ${options.reason} for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (isStale) {
      await this.syncUserCalendar(userId, organizationId);
      return this.buildFreshnessStatus(await this.getSyncState(userId), new Date());
    }

    return this.buildFreshnessStatus(syncState, now);
  }

  /**
   * Syncs calendar events for a user
   */
  async syncUserCalendar(userId: string, organizationId?: string): Promise<SyncResult> {
    const existing = this.syncPromises.get(userId);
    if (existing) {
      return existing;
    }

    const promise = this.syncUserCalendarInternal(userId, organizationId).finally(() => {
      this.syncPromises.delete(userId);
    });
    this.syncPromises.set(userId, promise);
    return promise;
  }

  private async syncUserCalendarInternal(userId: string, organizationId?: string): Promise<SyncResult> {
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
      result.freshness = await this.getFreshnessStatus(userId);
      return result;
    }

    try {
      const syncState = await this.getSyncState(userId);
      const existingSyncToken = syncState?.syncToken ?? undefined;

      const events = await this.fetchGoogleCalendarEvents(accessToken, existingSyncToken);

      for (const event of events.items) {
        try {
          const upserted = await this.upsertCalendarEvent(userId, organizationId, event);
          if (upserted === 'created') result.created++;
          if (upserted === 'updated') result.updated++;
          if (upserted === 'deleted') result.deleted++;
          if (upserted !== 'skipped') result.synced++;
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          result.errors.push(`Failed to process event ${event.id}: ${message}`);
        }
      }

      const now = new Date();
      const nextSync = new Date(now.getTime() + 2 * 60 * 60 * 1000);
      const updatedState = await this.updateSyncState(userId, {
        organizationId: organizationId ?? syncState?.organizationId ?? null,
        syncToken: events.nextSyncToken ?? null,
        lastSyncAt: now,
        nextSyncAt: nextSync,
        lastError: result.errors.length ? result.errors.join('; ') : null,
        consecutiveErrors: result.errors.length ? '1' : '0',
      });

      if (this.isWatchExpiringSoon(updatedState, now)) {
        try {
          await this.registerGoogleWatch(userId, organizationId);
        } catch (error) {
          this.logger.warn(
            `Failed to register Google watch during sync for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      result.freshness = await this.getFreshnessStatus(userId);

      this.logger.log(
        `Synced ${result.synced} events for user ${userId} (created: ${result.created}, updated: ${result.updated}, deleted: ${result.deleted})`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      result.errors.push(message);
      this.logger.error(`Calendar sync failed for user ${userId}: ${message}`);

      const existingState = await this.getSyncState(userId);
      if (existingState) {
        await this.drizzle.db
          .update(calendarSyncState)
          .set({
            organizationId: organizationId ?? existingState.organizationId ?? null,
            lastError: message,
            consecutiveErrors: sql`COALESCE(${calendarSyncState.consecutiveErrors}::int, 0) + 1`,
          })
          .where(eq(calendarSyncState.userId, userId));
      } else {
        await this.updateSyncState(userId, {
          organizationId: organizationId ?? null,
          lastError: message,
          consecutiveErrors: '1',
        });
      }
      result.freshness = await this.getFreshnessStatus(userId);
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
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
     url.searchParams.set('singleEvents', 'true');
     url.searchParams.set('showDeleted', 'true');

    if (syncToken) {
      url.searchParams.set('syncToken', syncToken);
    } else {
      const now = new Date();
      const lookbackStart = new Date(now.getTime() - 12 * 60 * 60 * 1000);
      const oneWeekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

      url.searchParams.set('timeMin', lookbackStart.toISOString());
      url.searchParams.set('timeMax', oneWeekLater.toISOString());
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

      if (response.status === 410) {
        this.logger.warn('Sync token expired, performing full sync');
        return this.fetchGoogleCalendarEvents(accessToken);
      }

      throw new Error(`Google Calendar API error: ${response.status} - ${errorText}`);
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
  ): Promise<'created' | 'updated' | 'deleted' | 'skipped'> {
    if (event.status === 'cancelled') {
      const result = await this.drizzle.db
        .delete(calendarEvents)
        .where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.googleEventId, event.id)));
      return (result.rowCount ?? 0) > 0 ? 'deleted' : 'skipped';
    }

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
      return 'skipped';
    }

    const meetingUrl = this.extractMeetingUrl(event);
    const attendees = event.attendees?.map((a) => a.email) ?? [];
    const attendeeProfiles = this.buildAttendeeProfiles(event.attendees);

    const existing = await this.drizzle.db
      .select({ id: calendarEvents.id })
      .from(calendarEvents)
      .where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.googleEventId, event.id)))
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

      return 'updated';
    }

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

    return 'created';
  }

  private isMissingAttendeeProfilesColumn(error: unknown): boolean {
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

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
    if (event.hangoutLink) {
      return event.hangoutLink;
    }

    if (event.conferenceData?.entryPoints) {
      const videoEntry = event.conferenceData.entryPoints.find(
        (ep) => ep.entryPointType === 'video',
      );
      if (videoEntry?.uri) {
        return videoEntry.uri;
      }
    }

    if (event.location) {
      const urlMatch = event.location.match(
        /https?:\/\/([\w.-]+\.)?zoom\.us\/[^\s]+|https?:\/\/teams\.microsoft\.com\/[^\s]+/i,
      );
      if (urlMatch) {
        return urlMatch[0];
      }
    }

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
  async getUpcomingEvents(userId: string, minutesAhead: number = 60): Promise<CalendarEvent[]> {
    const validMinutes =
      typeof minutesAhead === 'number' && !isNaN(minutesAhead) && minutesAhead > 0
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
    await this.updateSyncState(userId, { syncToken: null });
    this.logger.log(`Cleared sync token for user ${userId}, next sync will be full`);
  }

  /**
   * Gets users who need calendar sync
   */
  async getUsersNeedingSync(): Promise<Array<{ userId: string; organizationId: string | null }>> {
    const now = new Date();

    return this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        organizationId: calendarSyncState.organizationId,
      })
      .from(calendarSyncState)
      .where(
        or(
          lte(calendarSyncState.nextSyncAt, now),
          and(
            isNotNull(calendarSyncState.watchExpiresAt),
            lte(
              calendarSyncState.watchExpiresAt,
              new Date(now.getTime() + CALENDAR_FRESHNESS.watchRenewalBufferMs),
            ),
          ),
        ),
      );
  }

  async getTrackedUsers(): Promise<Array<{ userId: string; organizationId: string | null }>> {
    return this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        organizationId: calendarSyncState.organizationId,
      })
      .from(calendarSyncState);
  }

  /**
   * Marks an event as dismissed
   */
  async dismissEvent(eventId: string, userId: string): Promise<boolean> {
    const result = await this.drizzle.db
      .update(calendarEvents)
      .set({ isDismissed: true })
      .where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)));

    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Gets calendar events for a specific date (includes past and future events for that day)
   */
  async getEventsForDate(userId: string, date?: Date): Promise<CalendarEvent[]> {
    const targetDate = date && !isNaN(date.getTime()) ? date : new Date();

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
      this.logger.warn(`No access token for user ${userId}, cannot create event`);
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
          ? payload.attendees.map((email) => ({ email: email.trim() })).filter((a) => a.email)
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
        this.logger.error(`Google Calendar create event failed: ${response.status} - ${errorText}`);
        return null;
      }

      const created = (await response.json()) as GoogleCalendarEvent;
      this.logger.log(`Created calendar event ${created.id} for user ${userId}`);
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
      this.logger.warn(`No access token for user ${userId}, cannot update event`);
      return null;
    }

    const body: Record<string, unknown> = {};
    if (payload.title !== undefined) body.summary = payload.title;
    if (payload.description !== undefined) body.description = payload.description;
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
          ? payload.attendees.map((email) => ({ email: email.trim() })).filter((a) => a.email)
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
        this.logger.error(`Google Calendar update event failed: ${response.status} - ${errorText}`);
        return null;
      }

      const updated = (await response.json()) as GoogleCalendarEvent;
      this.logger.log(`Updated calendar event ${updated.id} for user ${userId}`);
      return updated;
    } catch (error) {
      this.logger.error(`Failed to update calendar event: ${error}`);
      return null;
    }
  }

  /**
   * Get a calendar event by internal ID (for update flow)
   */
  async getEventById(userId: string, eventId: string): Promise<CalendarEvent | null> {
    const [event] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)))
      .limit(1);

    return event ?? null;
  }

  async handleGoogleWebhookNotification(
    headers: GoogleCalendarWebhookHeaders,
  ): Promise<{ accepted: boolean; queued: boolean; userId?: string }> {
    if (!headers.channelId || !headers.resourceId) {
      this.logger.warn('Google Calendar webhook missing channel/resource identifiers');
      return { accepted: false, queued: false };
    }

    const [syncState] = await this.drizzle.db
      .select()
      .from(calendarSyncState)
      .where(eq(calendarSyncState.watchChannelId, headers.channelId))
      .limit(1);

    if (!syncState) {
      this.logger.warn(`Unknown Google Calendar watch channel received: ${headers.channelId}`);
      return { accepted: false, queued: false };
    }

    if (
      syncState.watchVerificationToken &&
      headers.channelToken &&
      syncState.watchVerificationToken !== headers.channelToken
    ) {
      this.logger.warn(`Google Calendar webhook token mismatch for user ${syncState.userId}`);
      return { accepted: false, queued: false };
    }

    if (syncState.watchResourceId && syncState.watchResourceId !== headers.resourceId) {
      this.logger.warn(`Google Calendar webhook resource mismatch for user ${syncState.userId}`);
      return { accepted: false, queued: false };
    }

    await this.updateSyncState(syncState.userId, {
      lastWebhookAt: new Date(),
      watchStatus: 'active',
      watchResourceUri: headers.resourceUri ?? syncState.watchResourceUri ?? null,
      watchLastError: null,
    });

    const queued = this.queueWebhookSync(
      syncState.userId,
      syncState.organizationId ?? undefined,
      headers.resourceState,
    );

    if (queued) {
      this.wsService.emitCalendarWatchSyncStarted(syncState.userId, {
        provider: 'google',
        resourceState: headers.resourceState ?? null,
        detectedAt: new Date().toISOString(),
        message: this.buildWatchSyncStartedMessage(headers.resourceState),
      });
    }

    return { accepted: true, queued, userId: syncState.userId };
  }

  private queueWebhookSync(
    userId: string,
    organizationId: string | undefined,
    resourceState?: string,
  ): boolean {
    if (this.queuedWebhookSyncs.has(userId)) {
      return false;
    }

    this.queuedWebhookSyncs.add(userId);
    setTimeout(() => {
      void (async () => {
        const startedAt = new Date();
        try {
          if (resourceState === 'not_exists') {
            await this.forceFullSync(userId);
          }
          const result = await this.syncUserCalendar(userId, organizationId);
          this.wsService.emitCalendarWatchSyncCompleted(userId, {
            provider: 'google',
            resourceState: resourceState ?? null,
            startedAt: startedAt.toISOString(),
            completedAt: new Date().toISOString(),
            created: result.created,
            updated: result.updated,
            deleted: result.deleted,
            synced: result.synced,
            message: this.buildWatchSyncCompletedMessage(result),
          });
        } catch (error) {
          this.logger.error(
            `Webhook-triggered calendar sync failed for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          this.queuedWebhookSyncs.delete(userId);
        }
      })();
    }, 0);
    return true;
  }

  private buildWatchSyncCompletedMessage(result: SyncResult): string {
    const changes: string[] = [];

    if (result.created > 0) {
      changes.push(`${result.created} added`);
    }
    if (result.updated > 0) {
      changes.push(`${result.updated} updated`);
    }
    if (result.deleted > 0) {
      changes.push(`${result.deleted} removed`);
    }

    if (changes.length === 0) {
      return 'Calendar sync finished. We checked for changes and your agenda is already up to date.';
    }

    return `Calendar sync finished. Detected ${changes.join(', ')} event${changes.length > 1 ? 's' : ''} and refreshed your agenda.`;
  }

  private buildWatchSyncStartedMessage(resourceState?: string): string {
    if (resourceState === 'not_exists') {
      return 'Google Calendar reported that an event may have been removed. We are syncing your agenda now to confirm the deletion.';
    }

    return 'Google Calendar reported a change. We are syncing your agenda now to pick up new, edited, or removed events.';
  }

  /**
   * Remove all calendar data for a user (called when Google OAuth is disconnected)
   */
  async cleanupUserCalendarData(userId: string): Promise<void> {
    const syncState = await this.getSyncState(userId);
    await this.stopGoogleWatch(userId, undefined, syncState);
    await this.drizzle.db.delete(calendarEvents).where(eq(calendarEvents.userId, userId));
    await this.drizzle.db.delete(calendarSyncState).where(eq(calendarSyncState.userId, userId));
    this.logger.log(`Cleaned up calendar data for user ${userId}`);
  }
}
