import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BookingProvider } from '../../database';
import { BookingTokenUnavailableError } from './booking.types';
import type { CalendlyInvitee, CalendlyScheduledEvent } from './calendly.normalizer';
import type { CalcomApiBooking, CalcomBookingReference } from './calcom.normalizer';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;
const CALENDLY_API = 'https://api.calendly.com';
const CALCOM_API = 'https://api.cal.com';
const CALCOM_BOOKING_API_VERSION = '2026-02-25';
const CALCOM_LIST_BOOKINGS_API_VERSION = '2026-05-01';

export class BookingApiError extends Error {
  constructor(
    readonly provider: BookingProvider,
    readonly status: number,
    path: string,
  ) {
    super(`${provider} API request ${path} failed with status ${status}`);
    this.name = 'BookingApiError';
  }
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
    throw new BookingApiError(provider, response.status, new URL(url).pathname);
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
