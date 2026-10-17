import type { CalendarProvider } from '../../database';
import { caldavUidFromExternalEventId } from '../providers/caldav/caldav-ics.mapper';
import { normalizeMeetingUrlForComparison } from '../providers/meeting-url-extractor';

export const BOOKING_MATCH_TOLERANCE_MS = 2 * 60 * 1000;
const MIN_CONTAINED_ID_LENGTH = 8;
const BOOKING_PROVIDERS = new Set<CalendarProvider>(['calendly', 'calcom']);

export interface BookingMatchInput {
  userId: string;
  startTime: Date;
  externalCalendarEventIds: string[];
  inviteeEmails: string[];
  meetingUrl: string | null;
}

export interface BookingMatchCandidate {
  id: string;
  userId: string;
  provider: CalendarProvider;
  externalEventId: string;
  externalCalendarId: string;
  startTime: Date;
  meetingUrl: string | null;
  attendees: string[] | null;
  eventStatus: string | null;
}

export type BookingMatchReason = 'external_id' | 'time_and_invitee' | 'time_and_meeting_url';

export interface BookingMatch {
  event: BookingMatchCandidate;
  reason: BookingMatchReason;
}

function isCancelled(event: BookingMatchCandidate): boolean {
  const status = event.eventStatus?.trim().toLowerCase();
  return status === 'cancelled' || status === 'canceled' || status === 'deleted';
}

function idMatches(event: BookingMatchCandidate, externalId: string): boolean {
  const id = externalId.trim();
  if (!id) return false;
  if (event.externalEventId === id) return true;
  if (event.provider === 'caldav') {
    return caldavUidFromExternalEventId(event.externalEventId, event.externalCalendarId) === id;
  }
  // Google recurring instances embed the series id; Google iCalUIDs are `${eventId}@google.com`.
  if (id.length >= MIN_CONTAINED_ID_LENGTH && event.externalEventId.includes(id)) return true;
  return id.startsWith(`${event.externalEventId}@`);
}

function closestByStart(
  candidates: BookingMatchCandidate[],
  startTime: Date,
): BookingMatchCandidate | null {
  let best: BookingMatchCandidate | null = null;
  for (const candidate of candidates) {
    if (
      !best ||
      Math.abs(candidate.startTime.getTime() - startTime.getTime()) <
        Math.abs(best.startTime.getTime() - startTime.getTime())
    ) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Links a booking to the calendar event the booking tool wrote to the host's
 * calendar. Tries, in order: the provider-reported calendar event id, then a
 * start within 2 minutes plus a shared invitee, then a start within 2 minutes
 * plus the same meeting link. Never crosses users, never matches a cancelled
 * event, and never matches another booking's fallback event.
 */
export function matchBookingToCalendarEvent(
  booking: BookingMatchInput,
  candidates: BookingMatchCandidate[],
): BookingMatch | null {
  // Tombstoned events (provider cancellation or a disconnected calendar) no
  // longer represent the meeting, so they never satisfy a match.
  const pool = candidates.filter(
    (candidate) =>
      candidate.userId === booking.userId &&
      !BOOKING_PROVIDERS.has(candidate.provider) &&
      !isCancelled(candidate),
  );

  const byId = pool.filter((candidate) =>
    booking.externalCalendarEventIds.some((externalId) => idMatches(candidate, externalId)),
  );
  const idMatch = closestByStart(byId, booking.startTime);
  if (idMatch) return { event: idMatch, reason: 'external_id' };

  const live = pool.filter(
    (candidate) =>
      Math.abs(candidate.startTime.getTime() - booking.startTime.getTime()) <=
      BOOKING_MATCH_TOLERANCE_MS,
  );

  const invitees = new Set(booking.inviteeEmails.map((email) => email.trim().toLowerCase()));
  const inviteeMatch = closestByStart(
    live.filter((candidate) =>
      (candidate.attendees ?? []).some((attendee) => invitees.has(attendee.trim().toLowerCase())),
    ),
    booking.startTime,
  );
  if (inviteeMatch) return { event: inviteeMatch, reason: 'time_and_invitee' };

  const bookingUrl = normalizeMeetingUrlForComparison(booking.meetingUrl);
  if (bookingUrl) {
    const urlMatch = closestByStart(
      live.filter(
        (candidate) => normalizeMeetingUrlForComparison(candidate.meetingUrl) === bookingUrl,
      ),
      booking.startTime,
    );
    if (urlMatch) return { event: urlMatch, reason: 'time_and_meeting_url' };
  }

  return null;
}

export interface BookingReconciliationInput {
  status: string;
  matchedEventId: string | null;
  currentMatchedEventId: string | null;
  hasFallback: boolean;
  /** Only consulted for an active, unmatched booking. */
  hasConnectedCalendar: () => Promise<boolean>;
}

export interface BookingReconciliationPlan {
  /** New matchedCalendarEventId; undefined leaves it unchanged. */
  matchedCalendarEventId?: string | null;
  upsertFallback: boolean;
  cancelFallback: boolean;
  clearFallbackPointer: boolean;
}

/**
 * Decides how a booking relates to calendar_events so each booked meeting is
 * represented (and captured) exactly once: a matched calendar event wins and
 * retires any fallback; a fallback exists only for an active booking of a
 * user with no connected calendar.
 */
export async function planBookingReconciliation(
  input: BookingReconciliationInput,
): Promise<BookingReconciliationPlan> {
  const live = input.status === 'active' || input.status === 'pending';
  if (!live) {
    return {
      upsertFallback: false,
      cancelFallback: input.hasFallback,
      clearFallbackPointer: false,
    };
  }

  if (input.matchedEventId) {
    return {
      ...(input.matchedEventId !== input.currentMatchedEventId
        ? { matchedCalendarEventId: input.matchedEventId }
        : {}),
      upsertFallback: false,
      cancelFallback: input.hasFallback,
      clearFallbackPointer: input.hasFallback,
    };
  }

  const unlink = input.currentMatchedEventId ? { matchedCalendarEventId: null } : {};
  if (input.status === 'active' && !(await input.hasConnectedCalendar())) {
    return { ...unlink, upsertFallback: true, cancelFallback: false, clearFallbackPointer: false };
  }
  return {
    ...unlink,
    upsertFallback: false,
    cancelFallback: input.hasFallback,
    clearFallbackPointer: false,
  };
}
