import { Injectable, Logger } from '@nestjs/common';
import { and, eq, or } from 'drizzle-orm';
import {
  DrizzleService,
  bookingProviderConnections,
  calendarBookings,
  type BookingProvider,
  type BookingProviderConnection,
  type CalendarBooking,
} from '../../database';
import {
  BookingApiError,
  BookingTokenClient,
  CalcomApiClient,
  CalendlyApiClient,
  type CalcomEventType,
  type CalendlyEventType,
} from './booking-api.clients';
import { BookingSyncService } from './booking-sync.service';
import { BookingTokenUnavailableError } from './booking.types';
import { calendlyScheduledEventUuid } from './calendly.normalizer';

const CALENDLY_AVAILABILITY_CHUNK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AVAILABILITY_RANGE_MS = 28 * 24 * 60 * 60 * 1000;
const MAX_SLOTS_RETURNED = 60;
const SLOT_MATCH_TOLERANCE_MS = 60 * 1000;

export const CALENDLY_PLAN_REQUIRED_MESSAGE =
  'Booking from Collabute needs a paid Calendly plan. I can send a scheduling link instead.';

export interface BookingConnectionSummary {
  provider: BookingProvider;
  /** Direct booking (Calendly Scheduling API) is believed available. */
  canBookDirectly: boolean;
}

export interface BookingEventTypeSummary {
  provider: BookingProvider;
  /** Calendly event type URI or Cal.com event type id (as a string). */
  eventTypeId: string;
  name: string;
  durationMinutes: number | null;
  slug: string | null;
  bookingUrl: string | null;
}

export interface BookingSlot {
  startTime: string;
}

export interface BookingSummary {
  bookingId: string;
  provider: BookingProvider;
  title: string;
  status: string;
  startTime: string;
  endTime: string;
  meetingUrl: string | null;
  rescheduleUrl: string | null;
  cancelUrl: string | null;
}

export type BookingActionFailureCode =
  | 'not_connected'
  | 'not_found'
  | 'plan_required'
  | 'slot_unavailable'
  | 'unsupported'
  | 'failed';

export type BookingActionResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: BookingActionFailureCode; error: string; retryable: boolean };

function fail(
  code: BookingActionFailureCode,
  error: string,
  retryable = false,
): { ok: false; code: BookingActionFailureCode; error: string; retryable: boolean } {
  return { ok: false, code, error, retryable };
}

export function toBookingSummary(booking: CalendarBooking): BookingSummary {
  return {
    bookingId: booking.id,
    provider: booking.provider,
    title: booking.title,
    status: booking.status,
    startTime: booking.startTime.toISOString(),
    endTime: booking.endTime.toISOString(),
    meetingUrl: booking.meetingUrl,
    rescheduleUrl: booking.rescheduleUrl,
    cancelUrl: booking.cancelUrl,
  };
}

/**
 * Picks the booking a chat reference points at: a calendar_bookings.id first,
 * otherwise the booking linked to that calendar event (live bookings first).
 */
export function pickBookingForReference(
  reference: string,
  candidates: CalendarBooking[],
): CalendarBooking | null {
  const direct = candidates.find((booking) => booking.id === reference);
  if (direct) return direct;
  const linked = candidates.filter(
    (booking) =>
      booking.matchedCalendarEventId === reference || booking.fallbackCalendarEventId === reference,
  );
  const rank = (booking: CalendarBooking) =>
    booking.status === 'active' ? 0 : booking.status === 'pending' ? 1 : 2;
  return (
    linked.sort((a, b) => rank(a) - rank(b) || b.updatedAt.getTime() - a.updatedAt.getTime())[0] ??
    null
  );
}

/** Whether a requested start matches an offered slot (to the minute). */
export function slotIsAvailable(startTime: string, slots: BookingSlot[]): boolean {
  const wanted = new Date(startTime).getTime();
  if (Number.isNaN(wanted)) return false;
  return slots.some(
    (slot) => Math.abs(new Date(slot.startTime).getTime() - wanted) < SLOT_MATCH_TOLERANCE_MS,
  );
}

/**
 * Chat-facing Calendly / Cal.com operations. Reads run directly; writes are
 * only called after the user confirms a pending action, and re-read the
 * booking afterwards so calendar_bookings is current.
 */
@Injectable()
export class BookingActionsService {
  private readonly logger = new Logger(BookingActionsService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly tokens: BookingTokenClient,
    private readonly calendly: CalendlyApiClient,
    private readonly calcom: CalcomApiClient,
    private readonly bookingSync: BookingSyncService,
  ) {}

  async listConnections(userId: string): Promise<BookingConnectionSummary[]> {
    const rows = await this.drizzle.db
      .select({
        provider: bookingProviderConnections.provider,
        webhookStatus: bookingProviderConnections.webhookStatus,
      })
      .from(bookingProviderConnections)
      .where(
        and(
          eq(bookingProviderConnections.userId, userId),
          eq(bookingProviderConnections.status, 'active'),
        ),
      );
    return rows.map((row) => ({
      provider: row.provider,
      // Calendly gates webhooks and the Scheduling API behind paid plans.
      canBookDirectly: row.provider === 'calcom' || row.webhookStatus === 'active',
    }));
  }

  private async connection(
    userId: string,
    provider: BookingProvider,
  ): Promise<BookingProviderConnection | null> {
    const [row] = await this.drizzle.db
      .select()
      .from(bookingProviderConnections)
      .where(
        and(
          eq(bookingProviderConnections.userId, userId),
          eq(bookingProviderConnections.provider, provider),
          eq(bookingProviderConnections.status, 'active'),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private label(provider: BookingProvider): string {
    return provider === 'calendly' ? 'Calendly' : 'Cal.com';
  }

  private toFailure(provider: BookingProvider, error: unknown) {
    if (error instanceof BookingTokenUnavailableError) {
      return error.retryable
        ? fail(
            'failed',
            `${this.label(provider)} is temporarily unavailable. Please try again.`,
            true,
          )
        : fail('not_connected', `${this.label(provider)} needs to be reconnected.`);
    }
    if (error instanceof BookingApiError) {
      if (error.status === 401) {
        return fail('not_connected', `${this.label(provider)} needs to be reconnected.`);
      }
      if (error.status === 404) {
        return fail(
          'not_found',
          `${this.label(provider)} couldn’t find that booking or event type.`,
        );
      }
      if (error.status === 429 || error.status >= 500) {
        return fail(
          'failed',
          `${this.label(provider)} is temporarily unavailable. Please try again.`,
          true,
        );
      }
      return fail(
        'failed',
        error.detail
          ? `${this.label(provider)} rejected the request: ${error.detail}`
          : `${this.label(provider)} rejected the request.`,
      );
    }
    this.logger.warn(
      `${provider} action failed: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
    return fail('failed', `${this.label(provider)} could not be reached. Please try again.`, true);
  }

  async listEventTypes(
    userId: string,
    provider?: BookingProvider,
  ): Promise<BookingActionResult<{ eventTypes: BookingEventTypeSummary[] }>> {
    const connections = (await this.listConnections(userId)).filter(
      (connection) => !provider || connection.provider === provider,
    );
    if (connections.length === 0) {
      return fail('not_connected', 'No booking tool (Calendly or Cal.com) is connected.');
    }
    const eventTypes: BookingEventTypeSummary[] = [];
    let lastFailure: ReturnType<typeof fail> | null = null;
    let succeeded = 0;
    for (const { provider: connected } of connections) {
      try {
        eventTypes.push(...(await this.providerEventTypes(userId, connected)));
        succeeded += 1;
      } catch (error) {
        lastFailure = this.toFailure(connected, error);
      }
    }
    if (succeeded === 0 && lastFailure) return lastFailure;
    return { ok: true, eventTypes };
  }

  private async providerEventTypes(
    userId: string,
    provider: BookingProvider,
  ): Promise<BookingEventTypeSummary[]> {
    const connection = await this.connection(userId, provider);
    if (!connection) return [];
    const accessToken = await this.tokens.getAccessToken(provider, userId);
    if (provider === 'calendly') {
      const types = await this.calendly.listEventTypes(accessToken, connection.externalUserId);
      return types.map((type: CalendlyEventType) => ({
        provider,
        eventTypeId: type.uri,
        name: type.name?.trim() || 'Event type',
        durationMinutes: type.duration ?? null,
        slug: type.slug ?? null,
        bookingUrl: type.scheduling_url ?? null,
      }));
    }
    const types = await this.calcom.listEventTypes(accessToken);
    return types
      .filter((type: CalcomEventType) => !type.hidden)
      .map((type: CalcomEventType) => ({
        provider,
        eventTypeId: String(type.id),
        name: type.title?.trim() || 'Event type',
        durationMinutes: type.lengthInMinutes ?? null,
        slug: type.slug ?? null,
        bookingUrl: type.bookingUrl ?? null,
      }));
  }

  /** Looks up one of the user's event types by id/uri, slug or name. */
  async findEventType(
    userId: string,
    provider: BookingProvider,
    reference: string,
  ): Promise<BookingEventTypeSummary | null> {
    const types = await this.providerEventTypes(userId, provider);
    const wanted = reference.trim().toLowerCase();
    if (!wanted) return null;
    return (
      types.find((type) => type.eventTypeId.toLowerCase() === wanted) ??
      types.find((type) => type.slug?.toLowerCase() === wanted) ??
      types.find((type) => type.name.toLowerCase() === wanted) ??
      types.find((type) => type.name.toLowerCase().includes(wanted)) ??
      null
    );
  }

  async getAvailableTimes(
    userId: string,
    input: {
      provider: BookingProvider;
      eventTypeId: string;
      startTime: string;
      endTime: string;
      timeZone?: string | null;
    },
  ): Promise<BookingActionResult<{ slots: BookingSlot[]; truncated: boolean }>> {
    const connection = await this.connection(userId, input.provider);
    if (!connection) return fail('not_connected', `${this.label(input.provider)} isn’t connected.`);
    const now = Date.now();
    const start = new Date(Math.max(new Date(input.startTime).getTime(), now + 60_000));
    const requestedEnd = new Date(input.endTime);
    if (Number.isNaN(start.getTime()) || Number.isNaN(requestedEnd.getTime())) {
      return fail('failed', 'Use ISO 8601 start and end times.');
    }
    const end = new Date(
      Math.min(requestedEnd.getTime(), start.getTime() + MAX_AVAILABILITY_RANGE_MS),
    );
    if (end <= start) return fail('failed', 'The end of the range must be in the future.');

    try {
      const accessToken = await this.tokens.getAccessToken(input.provider, userId);
      let starts: string[] = [];
      if (input.provider === 'calendly') {
        for (
          let chunkStart = start.getTime();
          chunkStart < end.getTime();
          chunkStart += CALENDLY_AVAILABILITY_CHUNK_MS
        ) {
          const chunkEnd = Math.min(chunkStart + CALENDLY_AVAILABILITY_CHUNK_MS, end.getTime());
          const times = await this.calendly.listAvailableTimes(accessToken, {
            eventTypeUri: input.eventTypeId,
            start: new Date(chunkStart),
            end: new Date(chunkEnd),
          });
          starts.push(
            ...times
              .filter((time) => !time.status || time.status === 'available')
              .map((time) => time.start_time),
          );
        }
      } else {
        const eventTypeId = Number(input.eventTypeId);
        if (!Number.isInteger(eventTypeId)) return fail('not_found', 'Unknown Cal.com event type.');
        starts = await this.calcom.getSlots(accessToken, {
          eventTypeId,
          start,
          end,
          timeZone: input.timeZone,
        });
      }
      const sorted = Array.from(
        new Set(starts.map((value) => new Date(value).toISOString())),
      ).sort();
      return {
        ok: true,
        slots: sorted.slice(0, MAX_SLOTS_RETURNED).map((startTime) => ({ startTime })),
        truncated: sorted.length > MAX_SLOTS_RETURNED,
      };
    } catch (error) {
      return this.toFailure(input.provider, error);
    }
  }

  async createSchedulingLink(
    userId: string,
    input: { provider: BookingProvider; eventTypeId: string; singleUse: boolean },
  ): Promise<BookingActionResult<{ schedulingUrl: string; singleUse: boolean }>> {
    const connection = await this.connection(userId, input.provider);
    if (!connection) return fail('not_connected', `${this.label(input.provider)} isn’t connected.`);
    try {
      const accessToken = await this.tokens.getAccessToken(input.provider, userId);
      if (input.provider === 'calendly') {
        // Calendly scheduling links are always single-use (max_event_count 1).
        const url = await this.calendly.createSchedulingLink(accessToken, input.eventTypeId);
        return { ok: true, schedulingUrl: url, singleUse: true };
      }
      const eventTypeId = Number(input.eventTypeId);
      if (!Number.isInteger(eventTypeId)) return fail('not_found', 'Unknown Cal.com event type.');
      if (input.singleUse) {
        const url = await this.calcom.createPrivateLink(accessToken, eventTypeId);
        return { ok: true, schedulingUrl: url, singleUse: true };
      }
      const type = (await this.calcom.listEventTypes(accessToken)).find(
        (candidate) => candidate.id === eventTypeId,
      );
      if (!type?.bookingUrl)
        return fail('not_found', 'That Cal.com event type has no booking page.');
      return { ok: true, schedulingUrl: type.bookingUrl, singleUse: false };
    } catch (error) {
      return this.toFailure(input.provider, error);
    }
  }

  async bookMeeting(
    userId: string,
    input: {
      provider: BookingProvider;
      eventTypeId: string;
      startTime: string;
      invitee: { name: string; email: string };
      timeZone: string;
      guests?: string[];
    },
  ): Promise<BookingActionResult<{ booking: BookingSummary | null; externalBookingId: string }>> {
    const connection = await this.connection(userId, input.provider);
    if (!connection) return fail('not_connected', `${this.label(input.provider)} isn’t connected.`);

    const slotStart = new Date(input.startTime);
    if (Number.isNaN(slotStart.getTime())) {
      return fail('failed', 'Use an ISO 8601 start time for the booking.');
    }
    const availability = await this.getAvailableTimes(userId, {
      provider: input.provider,
      eventTypeId: input.eventTypeId,
      startTime: new Date(slotStart.getTime() - 60 * 60 * 1000).toISOString(),
      endTime: new Date(slotStart.getTime() + 60 * 60 * 1000).toISOString(),
      timeZone: input.timeZone,
    });
    if (!availability.ok) return availability;
    if (!slotIsAvailable(input.startTime, availability.slots)) {
      return fail(
        'slot_unavailable',
        'That time is no longer available. Ask me for open times and pick another slot.',
      );
    }

    try {
      const accessToken = await this.tokens.getAccessToken(input.provider, userId);
      let externalBookingId: string | null;
      if (input.provider === 'calendly') {
        const eventType = await this.calendly
          .getEventType(accessToken, input.eventTypeId)
          .catch(() => null);
        const location =
          eventType?.pooling_type !== 'round_robin' && eventType?.locations?.length === 1
            ? eventType.locations[0]
            : null;
        try {
          const invitee = await this.calendly.createInvitee(accessToken, {
            eventTypeUri: input.eventTypeId,
            startTime: slotStart.toISOString(),
            invitee: {
              name: input.invitee.name,
              email: input.invitee.email,
              timezone: input.timeZone,
            },
            guests: input.guests,
            location: location?.kind
              ? {
                  kind: location.kind,
                  ...(location.location ? { location: location.location } : {}),
                }
              : null,
          });
          externalBookingId =
            calendlyScheduledEventUuid(invitee.event) ?? calendlyScheduledEventUuid(invitee.uri);
        } catch (error) {
          if (error instanceof BookingApiError && error.status === 403) {
            return fail('plan_required', CALENDLY_PLAN_REQUIRED_MESSAGE);
          }
          throw error;
        }
      } else {
        const eventTypeId = Number(input.eventTypeId);
        if (!Number.isInteger(eventTypeId)) return fail('not_found', 'Unknown Cal.com event type.');
        const booking = await this.calcom.createBooking(accessToken, {
          eventTypeId,
          start: slotStart.toISOString(),
          attendee: {
            name: input.invitee.name,
            email: input.invitee.email,
            timeZone: input.timeZone,
          },
          guests: input.guests,
        });
        externalBookingId = booking.uid;
      }
      if (!externalBookingId)
        return fail('failed', 'The booking was made but could not be read back.');
      const row = await this.refresh(userId, input.provider, externalBookingId);
      return { ok: true, externalBookingId, booking: row ? toBookingSummary(row) : null };
    } catch (error) {
      return this.toFailure(input.provider, error);
    }
  }

  /** Resolves a calendar_bookings.id or calendar_events.id to the user's booking. */
  async resolveBooking(userId: string, reference: string): Promise<CalendarBooking | null> {
    const trimmed = reference.trim();
    if (!trimmed) return null;
    const candidates = await this.drizzle.db
      .select()
      .from(calendarBookings)
      .where(
        and(
          eq(calendarBookings.userId, userId),
          or(
            eq(calendarBookings.id, trimmed),
            eq(calendarBookings.matchedCalendarEventId, trimmed),
            eq(calendarBookings.fallbackCalendarEventId, trimmed),
          ),
        ),
      );
    return pickBookingForReference(trimmed, candidates);
  }

  async cancelBooking(
    userId: string,
    input: { bookingId: string; reason?: string },
  ): Promise<BookingActionResult<{ booking: BookingSummary | null }>> {
    const booking = await this.resolveBooking(userId, input.bookingId);
    if (!booking) return fail('not_found', 'I couldn’t find that booking.');
    if (booking.status === 'cancelled' || booking.status === 'rejected') {
      return { ok: true, booking: toBookingSummary(booking) };
    }
    try {
      const accessToken = await this.tokens.getAccessToken(booking.provider, userId);
      if (booking.provider === 'calendly') {
        await this.calendly.cancelScheduledEvent(
          accessToken,
          booking.externalBookingId,
          input.reason,
        );
      } else {
        await this.calcom.cancelBooking(accessToken, booking.externalBookingId, input.reason);
      }
    } catch (error) {
      return this.toFailure(booking.provider, error);
    }
    const row = await this.refresh(userId, booking.provider, booking.externalBookingId);
    return { ok: true, booking: row ? toBookingSummary(row) : toBookingSummary(booking) };
  }

  async rescheduleBooking(
    userId: string,
    input: { bookingId: string; startTime?: string; reason?: string },
  ): Promise<
    BookingActionResult<{
      mode: 'rescheduled' | 'link';
      booking: BookingSummary | null;
      rescheduleUrl: string | null;
    }>
  > {
    const booking = await this.resolveBooking(userId, input.bookingId);
    if (!booking) return fail('not_found', 'I couldn’t find that booking.');
    if (booking.provider === 'calendly') {
      // Calendly has no reschedule API; the invitee's reschedule link is the path.
      return booking.rescheduleUrl
        ? {
            ok: true,
            mode: 'link',
            booking: toBookingSummary(booking),
            rescheduleUrl: booking.rescheduleUrl,
          }
        : fail('unsupported', 'Calendly didn’t provide a reschedule link for this booking.');
    }
    if (!input.startTime) return fail('failed', 'A new start time is required.');
    try {
      const accessToken = await this.tokens.getAccessToken('calcom', userId);
      const rescheduled = await this.calcom.rescheduleBooking(
        accessToken,
        booking.externalBookingId,
        {
          start: new Date(input.startTime).toISOString(),
          reason: input.reason,
        },
      );
      const row = await this.refresh(userId, 'calcom', rescheduled.uid);
      return {
        ok: true,
        mode: 'rescheduled',
        booking: row ? toBookingSummary(row) : null,
        rescheduleUrl: row?.rescheduleUrl ?? null,
      };
    } catch (error) {
      return this.toFailure('calcom', error);
    }
  }

  private async refresh(
    userId: string,
    provider: BookingProvider,
    externalBookingId: string,
  ): Promise<CalendarBooking | null> {
    try {
      return await this.bookingSync.refreshBooking(userId, provider, externalBookingId);
    } catch (error) {
      // The provider change succeeded; webhooks and polling reconcile later.
      this.logger.warn(
        `${provider} booking refresh failed: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      return null;
    }
  }
}
