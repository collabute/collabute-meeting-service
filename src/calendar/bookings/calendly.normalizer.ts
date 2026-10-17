import type { CalendarBookingAnswer, CalendarBookingInvitee } from '../../database';
import { extractMeetingUrlFromText } from '../providers/meeting-url-extractor';
import type { BookingStatus, NormalizedBooking } from './booking.types';

/** Subset of the Calendly v2 scheduled event resource (GET /scheduled_events/{uuid}). */
export interface CalendlyScheduledEvent {
  uri: string;
  name?: string | null;
  status?: 'active' | 'canceled' | string;
  start_time: string;
  end_time: string;
  event_type?: string | null;
  location?: {
    type?: string;
    location?: string | null;
    join_url?: string | null;
  } | null;
  updated_at?: string | null;
  event_memberships?: Array<{ user?: string; user_email?: string; user_name?: string }>;
  cancellation?: { reason?: string | null } | null;
  /** Deprecated by Calendly but still returned; id of the host calendar's event. */
  calendar_event?: { kind?: string; external_id?: string } | null;
}

/** Subset of the Calendly v2 invitee resource / webhook invitee payload. */
export interface CalendlyInvitee {
  uri?: string;
  email?: string | null;
  name?: string | null;
  status?: 'active' | 'canceled' | string;
  timezone?: string | null;
  event?: string | null;
  questions_and_answers?: Array<{ question?: string; answer?: string; position?: number }>;
  cancel_url?: string | null;
  reschedule_url?: string | null;
  rescheduled?: boolean;
  old_invitee?: string | null;
  new_invitee?: string | null;
  created_at?: string | null;
  cancellation?: { reason?: string | null } | null;
  scheduled_event?: CalendlyScheduledEvent | null;
}

export interface CalendlyWebhookEnvelope {
  event?: string;
  created_at?: string;
  payload?: CalendlyInvitee;
}

export interface ParsedCalendlyWebhook {
  kind: 'invitee.created' | 'invitee.canceled';
  scheduledEventUuid: string;
  invitee: CalendlyInvitee;
}

const SCHEDULED_EVENT_URI = /\/scheduled_events\/([^/?#]+)/;

/** Extracts the scheduled event UUID from a scheduled event or invitee URI. */
export function calendlyScheduledEventUuid(uri: string | null | undefined): string | null {
  return uri?.match(SCHEDULED_EVENT_URI)?.[1] ?? null;
}

export function lastUriSegment(uri: string | null | undefined): string | null {
  if (!uri) return null;
  const segment = uri.replace(/\/+$/, '').split('/').pop();
  return segment || null;
}

export function parseCalendlyWebhook(body: unknown): ParsedCalendlyWebhook | null {
  if (!body || typeof body !== 'object') return null;
  const envelope = body as CalendlyWebhookEnvelope;
  if (envelope.event !== 'invitee.created' && envelope.event !== 'invitee.canceled') return null;
  const invitee = envelope.payload;
  if (!invitee || typeof invitee !== 'object') return null;
  const scheduledEventUuid =
    calendlyScheduledEventUuid(invitee.event) ??
    calendlyScheduledEventUuid(invitee.scheduled_event?.uri) ??
    calendlyScheduledEventUuid(invitee.uri);
  if (!scheduledEventUuid) return null;
  return { kind: envelope.event, scheduledEventUuid, invitee };
}

function toInvitee(invitee: CalendlyInvitee): CalendarBookingInvitee | null {
  const email = invitee.email?.trim().toLowerCase();
  if (!email) return null;
  return {
    name: invitee.name?.trim() || null,
    email,
    timezone: invitee.timezone ?? null,
  };
}

function bookingStatus(event: CalendlyScheduledEvent): BookingStatus {
  return event.status === 'canceled' || event.status === 'cancelled' ? 'cancelled' : 'active';
}

/**
 * Normalizes a Calendly scheduled event and its invitees into one booking.
 * Group events carry several invitees; their answers are labelled per invitee.
 */
export function normalizeCalendlyBooking(
  event: CalendlyScheduledEvent,
  invitees: CalendlyInvitee[],
): NormalizedBooking {
  const externalBookingId =
    calendlyScheduledEventUuid(event.uri) ?? lastUriSegment(event.uri) ?? '';
  const status = bookingStatus(event);
  const sorted = [...invitees].sort((a, b) =>
    (a.created_at ?? '').localeCompare(b.created_at ?? ''),
  );
  const relevant =
    status === 'cancelled' ? sorted : sorted.filter((invitee) => invitee.status !== 'canceled');
  const bookingInvitees = relevant
    .map(toInvitee)
    .filter((invitee): invitee is CalendarBookingInvitee => Boolean(invitee));
  const primary = relevant[0] ?? sorted[0] ?? null;

  const formAnswers: CalendarBookingAnswer[] = [];
  for (const invitee of relevant) {
    const answers = [...(invitee.questions_and_answers ?? [])].sort(
      (a, b) => (a.position ?? 0) - (b.position ?? 0),
    );
    for (const answer of answers) {
      const question = answer.question?.trim();
      const value = answer.answer?.trim();
      if (!question || !value) continue;
      formAnswers.push({
        question: relevant.length > 1 && invitee.name ? `${question} (${invitee.name})` : question,
        answer: value,
      });
    }
  }

  const joinUrl = event.location?.join_url?.trim() || null;
  const locationText = event.location?.location?.trim() || null;
  const inviteeNames = bookingInvitees
    .map((invitee) => invitee.name)
    .filter((name): name is string => Boolean(name));
  const eventName = event.name?.trim() || null;
  const title = eventName
    ? inviteeNames.length
      ? `${eventName} with ${inviteeNames.join(', ')}`
      : eventName
    : inviteeNames.length
      ? `Meeting with ${inviteeNames.join(', ')}`
      : 'Calendly meeting';

  return {
    provider: 'calendly',
    externalBookingId,
    externalEventTypeId: lastUriSegment(event.event_type),
    eventTypeName: eventName,
    title,
    status,
    startTime: new Date(event.start_time),
    endTime: new Date(event.end_time),
    meetingUrl: joinUrl ?? extractMeetingUrlFromText([locationText]),
    location: locationText ?? joinUrl,
    invitees: bookingInvitees,
    formAnswers,
    cancelUrl: primary?.cancel_url ?? null,
    rescheduleUrl: primary?.reschedule_url ?? null,
    cancelReason: event.cancellation?.reason ?? primary?.cancellation?.reason ?? null,
    rescheduledFromExternalId: calendlyScheduledEventUuid(primary?.old_invitee),
    externalCalendarEventIds: event.calendar_event?.external_id
      ? [event.calendar_event.external_id]
      : [],
    hostExternalUserIds: (event.event_memberships ?? [])
      .map((membership) => membership.user)
      .filter((user): user is string => Boolean(user)),
    providerUpdatedAt: event.updated_at ? new Date(event.updated_at) : null,
  };
}

/** True when the connected Calendly user is a host of the event. */
export function isCalendlyEventOwnedBy(
  booking: Pick<NormalizedBooking, 'hostExternalUserIds'>,
  externalUserId: string,
): boolean {
  const target = lastUriSegment(externalUserId);
  return booking.hostExternalUserIds.some(
    (host) => host === externalUserId || (target !== null && lastUriSegment(host) === target),
  );
}
