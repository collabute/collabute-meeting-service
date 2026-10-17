import { and, eq, inArray, or } from 'drizzle-orm';
import {
  calendarBookings,
  type CalendarBooking,
  type CalendarEvent,
  type CalendarProvider,
} from '../../database';
import type { Database } from '../../database/drizzle.service';
import type { CalendarEventBookingDto } from '../calendar.types';

const STATUS_PRIORITY: Record<string, number> = {
  active: 0,
  pending: 1,
  cancelled: 2,
  rejected: 3,
};
const MAX_PROMPT_ANSWERS = 10;
const MAX_PROMPT_ANSWER_LENGTH = 300;

type EventIdentity = Pick<CalendarEvent, 'id' | 'provider' | 'externalEventId'>;

function isBookingProvider(provider: CalendarProvider): provider is 'calendly' | 'calcom' {
  return provider === 'calendly' || provider === 'calcom';
}

export function toCalendarEventBookingDto(booking: CalendarBooking): CalendarEventBookingDto {
  return {
    provider: booking.provider,
    bookingId: booking.id,
    eventTypeName: booking.eventTypeName,
    status: booking.status,
    invitees: booking.invitees,
    formAnswers: booking.formAnswers,
    rescheduleUrl: booking.rescheduleUrl,
    cancelUrl: booking.cancelUrl,
  };
}

function bookingBelongsTo(booking: CalendarBooking, event: EventIdentity): boolean {
  if (booking.matchedCalendarEventId === event.id || booking.fallbackCalendarEventId === event.id) {
    return true;
  }
  // A fallback event's external id is its booking's id, even after the pointer is cleared.
  return (
    isBookingProvider(event.provider) &&
    booking.provider === event.provider &&
    booking.externalBookingId === event.externalEventId
  );
}

function preferred(a: CalendarBooking, b: CalendarBooking): CalendarBooking {
  const priorityA = STATUS_PRIORITY[a.status] ?? 9;
  const priorityB = STATUS_PRIORITY[b.status] ?? 9;
  if (priorityA !== priorityB) return priorityA < priorityB ? a : b;
  return a.updatedAt.getTime() >= b.updatedAt.getTime() ? a : b;
}

/** Loads the booking (if any) that enriches each of a user's calendar events. */
export async function loadBookingsForEvents(
  db: Database,
  userId: string,
  events: EventIdentity[],
): Promise<Map<string, CalendarBooking>> {
  const result = new Map<string, CalendarBooking>();
  if (events.length === 0) return result;
  const ids = events.map((event) => event.id);
  const fallbackIds = events
    .filter((event) => isBookingProvider(event.provider))
    .map((event) => event.externalEventId);

  const rows = await db
    .select()
    .from(calendarBookings)
    .where(
      and(
        eq(calendarBookings.userId, userId),
        or(
          inArray(calendarBookings.matchedCalendarEventId, ids),
          inArray(calendarBookings.fallbackCalendarEventId, ids),
          ...(fallbackIds.length ? [inArray(calendarBookings.externalBookingId, fallbackIds)] : []),
        ),
      ),
    );

  for (const event of events) {
    for (const row of rows) {
      if (!bookingBelongsTo(row, event)) continue;
      const current = result.get(event.id);
      result.set(event.id, current ? preferred(current, row) : row);
    }
  }
  return result;
}

/**
 * Adds the optional `booking` field to each event and drops fallback events
 * whose booking has since been matched to a real calendar event, so a booked
 * meeting is never listed twice.
 */
export async function attachBookingDetails<T extends EventIdentity>(
  db: Database,
  userId: string,
  events: T[],
): Promise<Array<T & { booking?: CalendarEventBookingDto }>> {
  const bookings = await loadBookingsForEvents(db, userId, events);
  const output: Array<T & { booking?: CalendarEventBookingDto }> = [];
  for (const event of events) {
    const booking = bookings.get(event.id);
    if (
      booking &&
      isBookingProvider(event.provider) &&
      booking.matchedCalendarEventId &&
      booking.matchedCalendarEventId !== event.id
    ) {
      continue;
    }
    output.push(booking ? { ...event, booking: toCalendarEventBookingDto(booking) } : event);
  }
  return output;
}

/** Compact booking context for LLM prompts. Form answers are personal data: never log. */
export interface BookingPromptContext {
  eventType: string | null;
  bookingFormAnswers: Array<{ question: string; answer: string }>;
}

export function bookingPromptContext(
  booking: Pick<CalendarBooking, 'eventTypeName' | 'formAnswers'> | null | undefined,
): BookingPromptContext | null {
  if (!booking) return null;
  const answers = (booking.formAnswers ?? []).slice(0, MAX_PROMPT_ANSWERS).map((answer) => ({
    question: answer.question.slice(0, MAX_PROMPT_ANSWER_LENGTH),
    answer: answer.answer.slice(0, MAX_PROMPT_ANSWER_LENGTH),
  }));
  if (!booking.eventTypeName && answers.length === 0) return null;
  return { eventType: booking.eventTypeName ?? null, bookingFormAnswers: answers };
}
