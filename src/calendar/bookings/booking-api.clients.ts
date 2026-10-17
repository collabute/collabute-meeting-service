import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BookingProvider } from '../../database';
import { BookingTokenUnavailableError } from './booking.types';
import type { CalendlyInvitee, CalendlyScheduledEvent } from './calendly.normalizer';
import type { CalcomApiBooking, CalcomBookingReference } from './calcom.normalizer';

/** Calendly event type (GET /event_types). */
export interface CalendlyEventType {
  uri: string;
  name?: string | null;
  slug?: string | null;
  duration?: number | null;
  scheduling_url?: string | null;
  active?: boolean;
  pooling_type?: string | null;
  locations?: Array<{ kind?: string; location?: string }> | null;
}

/** Calendly available slot (GET /event_type_available_times). */
export interface CalendlyAvailableTime {
  status?: string;
  start_time: string;
  invitees_remaining?: number;
  scheduling_url?: string | null;
}

/** Cal.com event type (GET /v2/event-types, version 2026-06-12). */
export interface CalcomEventType {
  id: number;
  title?: string | null;
  slug?: string | null;
  lengthInMinutes?: number | null;
  bookingUrl?: string | null;
  hidden?: boolean;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;
const CALENDLY_API = 'https://api.calendly.com';
const CALCOM_API = 'https://api.cal.com';
const CALCOM_BOOKING_API_VERSION = '2026-02-25';
const CALCOM_LIST_BOOKINGS_API_VERSION = '2026-05-01';

const CALCOM_EVENT_TYPES_API_VERSION = '2026-06-12';
const CALCOM_SLOTS_API_VERSION = '2024-09-04';
const CALCOM_PRIVATE_LINKS_API_VERSION = '2024-09-04';

export class BookingApiError extends Error {
  constructor(
    readonly provider: BookingProvider,
    readonly status: number,
    path: string,
    /** Provider's own error message, for the user. Never logged. */
    readonly detail: string | null = null,
  ) {
    super(`${provider} API request ${path} failed with status ${status}`);
    this.name = 'BookingApiError';
  }
}

async function errorDetail(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as {
      message?: unknown;
      title?: unknown;
      error?: { message?: unknown } | string;
    };
    const message =
      typeof body.error === 'object' && typeof body.error?.message === 'string'
        ? body.error.message
        : typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : typeof body.title === 'string'
              ? body.title
              : null;
    return message ? message.slice(0, 300) : null;
  } catch {
    return null;
  }
}

async function sendJson<T>(
  provider: BookingProvider,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new BookingApiError(
      provider,
      response.status,
      new URL(url).pathname,
      await errorDetail(response),
    );
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : {}) as T;
}

/** Fetches booking-tool access tokens from the gateway. */
@Injectable()
export class BookingTokenClient {
  constructor(private readonly configService: ConfigService) {}

  async getAccessToken(provider: BookingProvider, userId: string): Promise<string> {
    const gatewayUrl = this.configService.get<string>('API_GATEWAY_URL');
    const internalKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!gatewayUrl || !internalKey) {
      throw new BookingTokenUnavailableError(provider, 'gateway_not_configured', false);
    }
    const path = provider === 'calendly' ? 'calendly-oauth' : 'calcom-oauth';
    let response: Response;
    try {
      response = await fetch(`${gatewayUrl}/api/${path}/access-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-key': internalKey },
        body: JSON.stringify({ userId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new BookingTokenUnavailableError(provider, 'gateway_unreachable', true);
    }
    if (!response.ok) {
      throw new BookingTokenUnavailableError(
        provider,
        `gateway_status_${response.status}`,
        response.status >= 500,
      );
    }
    const data = (await response.json()) as { accessToken?: string | null; error?: string };
    if (!data.accessToken) {
      throw new BookingTokenUnavailableError(provider, data.error ?? 'unknown', false);
    }
    return data.accessToken;
  }
}

async function getJson<T>(
  provider: BookingProvider,
  url: string,
  headers: Record<string, string>,
): Promise<T> {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new BookingApiError(
      provider,
      response.status,
      new URL(url).pathname,
      await errorDetail(response),
    );
  }
  return (await response.json()) as T;
}

/** Calendly API v2 (https://developer.calendly.com). */
@Injectable()
export class CalendlyApiClient {
  private headers(accessToken: string): Record<string, string> {
    return { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  }

  async getScheduledEvent(accessToken: string, uuid: string): Promise<CalendlyScheduledEvent> {
    const data = await getJson<{ resource: CalendlyScheduledEvent }>(
      'calendly',
      `${CALENDLY_API}/scheduled_events/${encodeURIComponent(uuid)}`,
      this.headers(accessToken),
    );
    return data.resource;
  }

  async listInvitees(accessToken: string, uuid: string): Promise<CalendlyInvitee[]> {
    const invitees: CalendlyInvitee[] = [];
    let url: string | null =
      `${CALENDLY_API}/scheduled_events/${encodeURIComponent(uuid)}/invitees?count=100`;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const data: {
        collection?: CalendlyInvitee[];
        pagination?: { next_page?: string | null };
      } = await getJson('calendly', url, this.headers(accessToken));
      invitees.push(...(data.collection ?? []));
      url = data.pagination?.next_page ?? null;
    }
    return invitees;
  }

  async listEventTypes(accessToken: string, userUri: string): Promise<CalendlyEventType[]> {
    const eventTypes: CalendlyEventType[] = [];
    const first = new URL(`${CALENDLY_API}/event_types`);
    first.searchParams.set('user', userUri);
    first.searchParams.set('active', 'true');
    first.searchParams.set('count', '100');
    let url: string | null = first.toString();
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const data: {
        collection?: CalendlyEventType[];
        pagination?: { next_page?: string | null };
      } = await getJson('calendly', url, this.headers(accessToken));
      eventTypes.push(...(data.collection ?? []));
      url = data.pagination?.next_page ?? null;
    }
    return eventTypes;
  }

  async getEventType(accessToken: string, eventTypeUri: string): Promise<CalendlyEventType> {
    const uuid = eventTypeUri.replace(/\/+$/, '').split('/').pop() ?? '';
    const data = await getJson<{ resource: CalendlyEventType }>(
      'calendly',
      `${CALENDLY_API}/event_types/${encodeURIComponent(uuid)}`,
      this.headers(accessToken),
    );
    return data.resource;
  }

  /** One request covers at most 7 days; callers chunk longer ranges. */
  async listAvailableTimes(
    accessToken: string,
    input: { eventTypeUri: string; start: Date; end: Date },
  ): Promise<CalendlyAvailableTime[]> {
    const url = new URL(`${CALENDLY_API}/event_type_available_times`);
    url.searchParams.set('event_type', input.eventTypeUri);
    url.searchParams.set('start_time', input.start.toISOString());
    url.searchParams.set('end_time', input.end.toISOString());
    const data = await getJson<{ collection?: CalendlyAvailableTime[] }>(
      'calendly',
      url.toString(),
      this.headers(accessToken),
    );
    return data.collection ?? [];
  }

  /** Single-use scheduling link for an event type (POST /scheduling_links). */
  async createSchedulingLink(accessToken: string, eventTypeUri: string): Promise<string> {
    const data = await sendJson<{ resource?: { booking_url?: string } }>(
      'calendly',
      `${CALENDLY_API}/scheduling_links`,
      this.headers(accessToken),
      { max_event_count: 1, owner: eventTypeUri, owner_type: 'EventType' },
    );
    const url = data.resource?.booking_url;
    if (!url) throw new BookingApiError('calendly', 502, '/scheduling_links');
    return url;
  }

  /** Scheduling API booking (POST /invitees). Paid Calendly plans only; free plans get 403. */
  async createInvitee(
    accessToken: string,
    input: {
      eventTypeUri: string;
      startTime: string;
      invitee: { name: string; email: string; timezone: string };
      guests?: string[];
      location?: { kind: string; location?: string } | null;
    },
  ): Promise<CalendlyInvitee> {
    const data = await sendJson<{ resource: CalendlyInvitee }>(
      'calendly',
      `${CALENDLY_API}/invitees`,
      this.headers(accessToken),
      {
        event_type: input.eventTypeUri,
        start_time: input.startTime,
        invitee: input.invitee,
        ...(input.guests?.length ? { event_guests: input.guests.slice(0, 10) } : {}),
        ...(input.location ? { location: input.location } : {}),
      },
    );
    return data.resource;
  }

  async cancelScheduledEvent(accessToken: string, uuid: string, reason?: string): Promise<void> {
    await sendJson(
      'calendly',
      `${CALENDLY_API}/scheduled_events/${encodeURIComponent(uuid)}/cancellation`,
      this.headers(accessToken),
      reason ? { reason } : {},
    );
  }

  async listScheduledEvents(
    accessToken: string,
    input: { userUri: string; minStart: Date; maxStart: Date; status: 'active' | 'canceled' },
  ): Promise<CalendlyScheduledEvent[]> {
    const events: CalendlyScheduledEvent[] = [];
    const first = new URL(`${CALENDLY_API}/scheduled_events`);
    first.searchParams.set('user', input.userUri);
    first.searchParams.set('min_start_time', input.minStart.toISOString());
    first.searchParams.set('max_start_time', input.maxStart.toISOString());
    first.searchParams.set('status', input.status);
    first.searchParams.set('count', '100');
    let url: string | null = first.toString();
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const data: {
        collection?: CalendlyScheduledEvent[];
        pagination?: { next_page?: string | null };
      } = await getJson('calendly', url, this.headers(accessToken));
      events.push(...(data.collection ?? []));
      url = data.pagination?.next_page ?? null;
    }
    return events;
  }
}

/** Cal.com API v2 (https://cal.com/docs/api-reference/v2). */
@Injectable()
export class CalcomApiClient {
  private headers(accessToken: string, apiVersion: string): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'cal-api-version': apiVersion,
    };
  }

  async getBookingReferences(
    accessToken: string,
    bookingUid: string,
  ): Promise<CalcomBookingReference[]> {
    const data = await getJson<{ data?: CalcomBookingReference[] }>(
      'calcom',
      `${CALCOM_API}/v2/bookings/${encodeURIComponent(bookingUid)}/references`,
      this.headers(accessToken, CALCOM_BOOKING_API_VERSION),
    );
    return Array.isArray(data.data) ? data.data : [];
  }

  async getBooking(accessToken: string, bookingUid: string): Promise<CalcomApiBooking | null> {
    const data = await getJson<{ data?: CalcomApiBooking | CalcomApiBooking[] }>(
      'calcom',
      `${CALCOM_API}/v2/bookings/${encodeURIComponent(bookingUid)}`,
      this.headers(accessToken, CALCOM_BOOKING_API_VERSION),
    );
    const booking = Array.isArray(data.data)
      ? data.data.find((item) => item.uid === bookingUid)
      : data.data;
    return booking ?? null;
  }

  async listEventTypes(accessToken: string): Promise<CalcomEventType[]> {
    const data = await getJson<{ data?: CalcomEventType[] }>(
      'calcom',
      `${CALCOM_API}/v2/event-types`,
      this.headers(accessToken, CALCOM_EVENT_TYPES_API_VERSION),
    );
    return Array.isArray(data.data) ? data.data : [];
  }

  /** Available start times keyed by date (GET /v2/slots). */
  async getSlots(
    accessToken: string,
    input: { eventTypeId: number; start: Date; end: Date; timeZone?: string | null },
  ): Promise<string[]> {
    const url = new URL(`${CALCOM_API}/v2/slots`);
    url.searchParams.set('eventTypeId', String(input.eventTypeId));
    url.searchParams.set('start', input.start.toISOString());
    url.searchParams.set('end', input.end.toISOString());
    if (input.timeZone) url.searchParams.set('timeZone', input.timeZone);
    const data = await getJson<{ data?: Record<string, Array<{ start?: string } | string>> }>(
      'calcom',
      url.toString(),
      this.headers(accessToken, CALCOM_SLOTS_API_VERSION),
    );
    return Object.values(data.data ?? {})
      .flat()
      .map((slot) => (typeof slot === 'string' ? slot : slot.start))
      .filter((start): start is string => Boolean(start));
  }

  /** Private booking link limited to one booking. */
  async createPrivateLink(accessToken: string, eventTypeId: number): Promise<string> {
    const data = await sendJson<{ data?: { bookingUrl?: string }; bookingUrl?: string }>(
      'calcom',
      `${CALCOM_API}/v2/event-types/${encodeURIComponent(String(eventTypeId))}/private-links`,
      this.headers(accessToken, CALCOM_PRIVATE_LINKS_API_VERSION),
      { maxUsageCount: 1 },
    );
    const url = data.data?.bookingUrl ?? data.bookingUrl;
    if (!url) throw new BookingApiError('calcom', 502, '/v2/event-types/private-links');
    return url;
  }

  async createBooking(
    accessToken: string,
    input: {
      eventTypeId: number;
      start: string;
      attendee: { name: string; email: string; timeZone: string };
      guests?: string[];
    },
  ): Promise<CalcomApiBooking> {
    const data = await sendJson<{ data?: CalcomApiBooking | CalcomApiBooking[] }>(
      'calcom',
      `${CALCOM_API}/v2/bookings`,
      this.headers(accessToken, CALCOM_BOOKING_API_VERSION),
      {
        start: input.start,
        eventTypeId: input.eventTypeId,
        attendee: input.attendee,
        ...(input.guests?.length ? { guests: input.guests } : {}),
      },
    );
    const booking = Array.isArray(data.data) ? data.data[0] : data.data;
    if (!booking?.uid) throw new BookingApiError('calcom', 502, '/v2/bookings');
    return booking;
  }

  async cancelBooking(accessToken: string, bookingUid: string, reason?: string): Promise<void> {
    await sendJson(
      'calcom',
      `${CALCOM_API}/v2/bookings/${encodeURIComponent(bookingUid)}/cancel`,
      this.headers(accessToken, CALCOM_BOOKING_API_VERSION),
      reason ? { cancellationReason: reason } : {},
    );
  }

  async rescheduleBooking(
    accessToken: string,
    bookingUid: string,
    input: { start: string; reason?: string },
  ): Promise<CalcomApiBooking> {
    const data = await sendJson<{ data?: CalcomApiBooking | CalcomApiBooking[] }>(
      'calcom',
      `${CALCOM_API}/v2/bookings/${encodeURIComponent(bookingUid)}/reschedule`,
      this.headers(accessToken, CALCOM_BOOKING_API_VERSION),
      { start: input.start, ...(input.reason ? { reschedulingReason: input.reason } : {}) },
    );
    const booking = Array.isArray(data.data) ? data.data[0] : data.data;
    if (!booking?.uid) throw new BookingApiError('calcom', 502, '/v2/bookings/reschedule');
    return booking;
  }

  async listBookings(
    accessToken: string,
    input: { afterStart: Date; beforeEnd: Date },
  ): Promise<CalcomApiBooking[]> {
    const bookings: CalcomApiBooking[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`${CALCOM_API}/v2/bookings`);
      url.searchParams.set('afterStart', input.afterStart.toISOString());
      url.searchParams.set('beforeEnd', input.beforeEnd.toISOString());
      url.searchParams.set('limit', '100');
      if (cursor) url.searchParams.set('cursor', cursor);
      const data: {
        data?: Array<CalcomApiBooking | CalcomApiBooking[]>;
        pagination?: { hasMore?: boolean; nextCursor?: string | null };
      } = await getJson(
        'calcom',
        url.toString(),
        this.headers(accessToken, CALCOM_LIST_BOOKINGS_API_VERSION),
      );
      for (const item of data.data ?? []) {
        if (Array.isArray(item)) bookings.push(...item);
        else bookings.push(item);
      }
      cursor = data.pagination?.hasMore ? (data.pagination.nextCursor ?? null) : null;
      if (!cursor) break;
    }
    return bookings;
  }
}
