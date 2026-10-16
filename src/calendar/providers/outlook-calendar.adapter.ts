import { randomUUID } from 'node:crypto';
import type { Logger } from '@nestjs/common';
import type { CalendarSyncState } from '../../database';
import { CALENDAR_FRESHNESS } from '../calendar.constants';
import type {
  CalendarAttendeeProfile,
  MicrosoftGraphDeltaResponse,
  MicrosoftGraphEvent,
} from '../calendar.types';
import {
  CALENDAR_ACCESS_UNAVAILABLE_ERROR,
  CalendarAccessUnavailableError,
  type CalendarProviderAdapter,
  type NormalizedCalendarEvent,
  type ProviderWatchCreateResult,
  type ProviderWatchFailure,
} from './calendar-provider.types';

const DISABLED_WATCH_STATUS = 'disabled';

type OutlookIdentityEvent = MicrosoftGraphEvent & {
  isOrganizer?: boolean;
  organizer?: { emailAddress?: { address?: string; name?: string } };
  responseStatus?: { response?: string };
};

export class OutlookCalendarAdapter implements CalendarProviderAdapter<MicrosoftGraphEvent> {
  readonly provider = 'outlook' as const;
  readonly label = 'Outlook';
  readonly accessTokenPath = '/api/microsoft-oauth/access-token';
  readonly webhookPath = 'microsoft';
  readonly messages = {
    watchDisabledDuringRegistration:
      'Outlook calendar connection disabled during watch registration',
    watchRegistered: 'Registered Outlook Calendar subscription',
  };

  constructor(private readonly logger: Logger) {}

  async fetchEvents(
    accessToken: string,
    syncToken?: string,
  ): Promise<{ items: MicrosoftGraphEvent[]; syncToken: string | null }> {
    const events = await this.fetchCalendarEvents(accessToken, syncToken);
    return { items: events.items, syncToken: events.deltaLink ?? syncToken ?? null };
  }

  async fetchCalendarEvents(
    accessToken: string,
    deltaLink?: string,
  ): Promise<{ items: MicrosoftGraphEvent[]; deltaLink?: string | null }> {
    let nextUrl = deltaLink;

    if (!nextUrl) {
      const now = new Date();
      const lookbackStart = new Date(now.getTime() - 12 * 60 * 60 * 1000);
      const oneWeekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const url = new URL('https://graph.microsoft.com/v1.0/me/calendarView/delta');
      url.searchParams.set('startDateTime', lookbackStart.toISOString());
      url.searchParams.set('endDateTime', oneWeekLater.toISOString());
      url.searchParams.set('$top', '100');
      nextUrl = url.toString();
    }

    const items: MicrosoftGraphEvent[] = [];
    let latestDeltaLink: string | null = null;
    let pageCount = 0;

    while (nextUrl && pageCount < 20) {
      pageCount++;
      const response = await fetch(nextUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Prefer: 'outlook.timezone="UTC"',
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        if (response.status === 410 && deltaLink) {
          this.logger.warn('Outlook delta token expired, performing full sync');
          return this.fetchCalendarEvents(accessToken);
        }
        if (response.status === 401 || response.status === 403) {
          throw new CalendarAccessUnavailableError('outlook', response.status);
        }
        throw new Error(`Microsoft Graph Calendar API error: ${response.status} - ${errorText}`);
      }

      const payload = (await response.json()) as MicrosoftGraphDeltaResponse;
      items.push(...(payload.value ?? []));
      nextUrl = payload['@odata.nextLink'];
      latestDeltaLink = payload['@odata.deltaLink'] ?? latestDeltaLink;
    }

    return { items, deltaLink: latestDeltaLink };
  }

  eventId(raw: MicrosoftGraphEvent): string {
    return raw.id;
  }

  isCancelled(raw: MicrosoftGraphEvent): boolean {
    return Boolean(raw.isCancelled);
  }

  async normalize(event: MicrosoftGraphEvent): Promise<NormalizedCalendarEvent | null> {
    const startTime = this.parseGraphDateTime(event.start);
    const endTime = this.parseGraphDateTime(event.end);

    if (!startTime || !endTime || isNaN(startTime.getTime()) || isNaN(endTime.getTime())) {
      this.logger.warn(`Outlook event ${event.id} has no valid start/end time`);
      return null;
    }

    const outlookIdentity = event as OutlookIdentityEvent;
    return {
      externalEventId: event.id,
      externalCalendarId: 'primary',
      title: event.subject?.trim() || 'Untitled Event',
      description: event.body?.content ?? event.bodyPreview ?? null,
      startTime,
      endTime,
      meetingUrl: this.extractMeetingUrl(event),
      sourceUrl: event.webLink ?? null,
      organizerEmail:
        outlookIdentity.organizer?.emailAddress?.address?.trim().toLowerCase() ?? null,
      organizerDisplayName: outlookIdentity.organizer?.emailAddress?.name?.trim() ?? null,
      organizerIsSelf: Boolean(outlookIdentity.isOrganizer),
      selfAttendeeEmail: null,
      selfResponseStatus: outlookIdentity.responseStatus?.response ?? null,
      attendees: this.getAttendeeEmails(event),
      attendeeProfiles: this.getAttendeeProfiles(event),
      location: event.location?.displayName ?? null,
      eventStatus: 'confirmed',
    };
  }

  parseGraphDateTime(
    value: MicrosoftGraphEvent['start'] | MicrosoftGraphEvent['end'],
  ): Date | null {
    const dateTime = value?.dateTime?.trim();
    if (!dateTime) return null;

    const normalizedDateTime = dateTime.replace(/\.(\d{3})\d*(?=Z|[+-]\d{2}:?\d{2}|$)/, '.$1');
    const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalizedDateTime);
    const isUtc = value?.timeZone?.toUpperCase() === 'UTC';
    const parsed = new Date(hasOffset || !isUtc ? normalizedDateTime : `${normalizedDateTime}Z`);

    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private getAttendeeEmails(event: MicrosoftGraphEvent): string[] {
    return (
      event.attendees
        ?.map((attendee) => attendee.emailAddress?.address?.trim().toLowerCase())
        .filter((email): email is string => Boolean(email)) ?? []
    );
  }

  private getAttendeeProfiles(event: MicrosoftGraphEvent): CalendarAttendeeProfile[] {
    return (
      event.attendees?.flatMap((attendee): CalendarAttendeeProfile[] => {
        const email = attendee.emailAddress?.address?.trim().toLowerCase();
        if (!email) return [];

        return [
          {
            email,
            displayName: attendee.emailAddress?.name?.trim() || null,
            avatarUrl: null as string | null,
          },
        ];
      }) ?? []
    );
  }

  private extractMeetingUrl(event: MicrosoftGraphEvent): string | null {
    if (event.onlineMeeting?.joinUrl) {
      return event.onlineMeeting.joinUrl;
    }

    const haystack = [
      event.location?.displayName,
      event.body?.content,
      event.bodyPreview,
      event.webLink,
    ]
      .filter((value): value is string => Boolean(value))
      .join('\n');

    const urlMatch = haystack.match(
      /https?:\/\/teams\.microsoft\.com\/[^\s<"]+|https?:\/\/([\w.-]+\.)?zoom\.us\/[^\s<"]+|https?:\/\/meet\.google\.com\/[^\s<"]+/i,
    );

    return urlMatch?.[0] ?? null;
  }

  hasWatchIdentity(state: CalendarSyncState | null | undefined): boolean {
    return Boolean(state?.watchChannelId);
  }

  async createWatch(
    accessToken: string,
    input: { userId: string; webhookAddress: string; now: Date },
  ): Promise<ProviderWatchCreateResult> {
    const clientState = `${input.userId}:${randomUUID()}`;
    const expiration = new Date(
      input.now.getTime() + CALENDAR_FRESHNESS.outlookWebhookTtlSeconds * 1000,
    );

    const response = await fetch('https://graph.microsoft.com/v1.0/subscriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        changeType: 'created,updated,deleted',
        notificationUrl: input.webhookAddress,
        resource: 'me/events',
        expirationDateTime: expiration.toISOString(),
        clientState,
      }),
    });

    if (!response.ok) {
      return { ok: false, status: response.status, errorText: await response.text() };
    }

    const payload = (await response.json()) as {
      id: string;
      resource?: string;
      expirationDateTime?: string;
    };
    return {
      ok: true,
      registration: {
        values: {
          watchChannelId: payload.id,
          watchResourceId: payload.id,
          watchResourceUri: payload.resource ?? 'me/events',
          watchVerificationToken: clientState,
          watchExpiresAt: payload.expirationDateTime
            ? new Date(payload.expirationDateTime)
            : expiration,
        },
        compensate: () => this.compensateWatch(accessToken, payload.id),
      },
    };
  }

  watchRegistrationFailure(status: number, errorText: string): ProviderWatchFailure {
    const hasCalendarAccessError = status === 401 || status === 403;
    return {
      watchStatus: hasCalendarAccessError ? DISABLED_WATCH_STATUS : 'error',
      watchLastError: hasCalendarAccessError
        ? `${CALENDAR_ACCESS_UNAVAILABLE_ERROR}: outlook calendar access denied (${status})`
        : `register_failed:${status}:${errorText}`,
      error: hasCalendarAccessError
        ? new CalendarAccessUnavailableError('outlook', status)
        : new Error(`Outlook Calendar subscription failed: ${status} - ${errorText}`),
    };
  }

  missingStopTokenMessage(userId: string): string {
    return `Unable to stop Outlook subscription for user ${userId}: missing token`;
  }

  async stopWatch(accessToken: string, state: CalendarSyncState, userId: string): Promise<void> {
    try {
      const response = await fetch(
        `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(state.watchChannelId ?? '')}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );

      if (!response.ok && response.status !== 404) {
        this.logger.warn(`Outlook subscription stop failed for user ${userId}: ${response.status}`);
      }
    } catch (error) {
      this.logger.warn(`Failed to stop Outlook subscription for user ${userId}:`, error);
    }
  }

  private async compensateWatch(accessToken: string, subscriptionId: string): Promise<void> {
    try {
      const response = await fetch(
        `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(subscriptionId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );
      if (!response.ok && response.status !== 404) {
        this.logger.warn(
          `Outlook compensating subscription stop failed with status ${response.status}`,
        );
      }
    } catch {
      this.logger.warn('Outlook compensating subscription stop failed');
    }
  }
}
