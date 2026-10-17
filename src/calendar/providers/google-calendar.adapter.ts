import { randomUUID } from 'node:crypto';
import type { Logger } from '@nestjs/common';
import type { CalendarSyncState } from '../../database';
import { CALENDAR_FRESHNESS } from '../calendar.constants';
import type { CalendarAvatarService } from '../calendar-avatar.service';
import type { GoogleCalendarEvent, GoogleCalendarListResponse } from '../calendar.types';
import type {
  CalendarProviderAdapter,
  NormalizedCalendarEvent,
  ProviderWatchCreateResult,
  ProviderWatchFailure,
} from './calendar-provider.types';

type GoogleIdentityEvent = GoogleCalendarEvent & {
  organizer?: { email?: string; displayName?: string; self?: boolean };
};

export class GoogleCalendarAdapter implements CalendarProviderAdapter<GoogleCalendarEvent> {
  readonly provider = 'google' as const;
  readonly label = 'Google';
  readonly accessTokenPath = '/api/google-oauth/access-token';
  readonly webhookPath = 'google';
  readonly messages = {
    watchDisabledDuringRegistration:
      'Google calendar connection disabled during watch registration',
    watchRegistered: 'Registered Google Calendar watch',
  };

  constructor(
    private readonly logger: Logger,
    private readonly calendarAvatarService: CalendarAvatarService,
  ) {}

  async fetchEvents(
    accessToken: string,
    syncToken?: string,
  ): Promise<{ items: GoogleCalendarEvent[]; syncToken: string | null }> {
    const events = await this.fetchCalendarEvents(accessToken, syncToken);
    return { items: events.items, syncToken: events.nextSyncToken ?? null };
  }

  async fetchCalendarEvents(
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
        return this.fetchCalendarEvents(accessToken);
      }

      throw new Error(`Google Calendar API error: ${response.status} - ${errorText}`);
    }

    return response.json() as Promise<GoogleCalendarListResponse>;
  }

  eventId(raw: GoogleCalendarEvent): string {
    return raw.id;
  }

  isCancelled(raw: GoogleCalendarEvent): boolean {
    return raw.status === 'cancelled';
  }

  async normalize(
    event: GoogleCalendarEvent,
    context: { userId: string; accessToken: string },
  ): Promise<NormalizedCalendarEvent | null> {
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
      return null;
    }

    const meetingUrl = this.extractMeetingUrl(event);
    const googleIdentity = event as GoogleIdentityEvent;
    const selfAttendee = event.attendees?.find((attendee) => attendee.self);
    const attendeeProfiles = await this.calendarAvatarService.enrichProfiles(
      context.userId,
      context.accessToken,
      event.attendees ?? [],
    );

    return {
      externalEventId: event.id,
      externalCalendarId: 'primary',
      title: event.summary || 'Untitled Event',
      description: event.description ?? null,
      startTime,
      endTime,
      meetingUrl,
      sourceUrl: event.htmlLink ?? null,
      organizerEmail: googleIdentity.organizer?.email?.trim().toLowerCase() ?? null,
      organizerDisplayName: googleIdentity.organizer?.displayName?.trim() ?? null,
      organizerIsSelf: Boolean(googleIdentity.organizer?.self),
      selfAttendeeEmail: selfAttendee?.email?.trim().toLowerCase() ?? null,
      selfResponseStatus: selfAttendee?.responseStatus ?? null,
      attendees: event.attendees?.map((a) => a.email) ?? [],
      attendeeProfiles,
      location: event.location ?? null,
      eventStatus: event.status ?? 'confirmed',
    };
  }

  extractMeetingUrl(event: GoogleCalendarEvent): string | null {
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

  hasWatchIdentity(state: CalendarSyncState | null | undefined): boolean {
    return Boolean(state?.watchChannelId && state.watchResourceId);
  }

  async createWatch(
    accessToken: string,
    input: { userId: string; webhookAddress: string; now: Date },
  ): Promise<ProviderWatchCreateResult> {
    const channelId = randomUUID();
    const verificationToken = `${input.userId}:${randomUUID()}`;
    const expiration = input.now.getTime() + CALENDAR_FRESHNESS.webhookTtlSeconds * 1000;

    const response = await fetch(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events/watch',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: channelId,
          type: 'web_hook',
          address: input.webhookAddress,
          token: verificationToken,
          expiration,
        }),
      },
    );

    if (!response.ok) {
      return { ok: false, status: response.status, errorText: await response.text() };
    }

    const payload = (await response.json()) as {
      id: string;
      resourceId: string;
      resourceUri?: string;
      expiration?: string;
    };

    return {
      ok: true,
      registration: {
        values: {
          watchChannelId: payload.id,
          watchResourceId: payload.resourceId,
          watchResourceUri: payload.resourceUri ?? null,
          watchVerificationToken: verificationToken,
          watchExpiresAt: payload.expiration
            ? new Date(Number(payload.expiration))
            : new Date(expiration),
        },
        compensate: () => this.compensateWatch(accessToken, payload.id, payload.resourceId),
      },
    };
  }

  watchRegistrationFailure(status: number, errorText: string): ProviderWatchFailure {
    return {
      watchStatus: 'error',
      watchLastError: `register_failed:${status}:${errorText}`,
      error: new Error(`Google Calendar watch registration failed: ${status} - ${errorText}`),
    };
  }

  missingStopTokenMessage(userId: string): string {
    return `Unable to stop Google watch for user ${userId}: missing access token`;
  }

  async stopWatch(accessToken: string, state: CalendarSyncState, userId: string): Promise<void> {
    try {
      const response = await fetch('https://www.googleapis.com/calendar/v3/channels/stop', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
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

  private async compensateWatch(
    accessToken: string,
    channelId: string,
    resourceId: string,
  ): Promise<void> {
    try {
      const response = await fetch('https://www.googleapis.com/calendar/v3/channels/stop', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ id: channelId, resourceId }),
      });
      if (!response.ok && response.status !== 404) {
        this.logger.warn(
          `Google Calendar compensating watch stop failed with status ${response.status}`,
        );
      }
    } catch {
      this.logger.warn('Google Calendar compensating watch stop failed');
    }
  }
}
