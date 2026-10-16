import type { CalendarBookingAnswer, CalendarBookingInvitee } from '../../database';
import { extractMeetingUrlFromText } from '../providers/meeting-url-extractor';
import type { BookingStatus, NormalizedBooking } from './booking.types';

export const CALCOM_WEBHOOK_TRIGGERS = [
  'BOOKING_CREATED',
  'BOOKING_RESCHEDULED',
  'BOOKING_CANCELLED',
  'BOOKING_REJECTED',
  'BOOKING_REQUESTED',
] as const;
export type CalcomWebhookTrigger = (typeof CALCOM_WEBHOOK_TRIGGERS)[number];

interface CalcomPerson {
  id?: number | string;
  name?: string | null;
  email?: string | null;
  timeZone?: string | null;
}

/** Booking payload of a Cal.com webhook (payload version 2021-10-20). */
export interface CalcomWebhookBooking {
  uid?: string;
  bookingId?: number;
  title?: string;
  eventTitle?: string | null;
  type?: string | null;
  eventTypeId?: number | string | null;
  startTime?: string;
  endTime?: string;
  organizer?: CalcomPerson | null;
  attendees?: CalcomPerson[];
  responses?: Record<string, { label?: string; value?: unknown; isHidden?: boolean } | undefined>;
  location?: string | null;
  videoCallData?: { url?: string | null } | null;
  metadata?: { videoCallUrl?: string | null } | null;
  iCalUID?: string | null;
  status?: string | null;
  rescheduleUid?: string | null;
  cancellationReason?: string | null;
  rejectionReason?: string | null;
  bookerUrl?: string | null;
}

export interface CalcomWebhookEnvelope {
  triggerEvent?: string;
  createdAt?: string;
  payload?: CalcomWebhookBooking;
}

/** Booking resource from Cal.com API v2 (BookingOutput_2024_08_13). */
export interface CalcomApiBooking {
  uid: string;
  title?: string;
  status?: string;
  start: string;
  end: string;
  eventTypeId?: number;
  eventType?: { id?: number; slug?: string } | null;
  hosts?: CalcomPerson[];
  attendees?: CalcomPerson[];
  location?: string | null;
  meetingUrl?: string | null;
  bookingFieldsResponses?: Record<string, unknown>;
  rescheduledFromUid?: string | null;
  icsUid?: string | null;
  cancellationReason?: string | null;
  updatedAt?: string | null;
}

/** Booking reference from GET /v2/bookings/{uid}/references. */
export interface CalcomBookingReference {
  type?: string;
  eventUid?: string | null;
  destinationCalendarId?: string | null;
}

const CALENDAR_REFERENCE_TYPES = new Set([
  'google_calendar',
  'office365_calendar',
  'apple_calendar',
  'caldav_calendar',
  'ics-feed_calendar',
  'exchange2013_calendar',
  'exchange2016_calendar',
  'exchange_calendar',
]);

// Booking-form fields that duplicate structured booking data.
const STANDARD_FIELDS = new Set([
  'name',
  'email',
  'location',
  'guests',
  'rescheduleReason',
  'attendeePhoneNumber',
  'title',
]);

export interface ParsedCalcomWebhook {
  trigger: CalcomWebhookTrigger;
  booking: CalcomWebhookBooking;
}

export function parseCalcomWebhook(body: unknown): ParsedCalcomWebhook | null {
  if (!body || typeof body !== 'object') return null;
  const envelope = body as CalcomWebhookEnvelope;
  const trigger = envelope.triggerEvent as CalcomWebhookTrigger | undefined;
  if (!trigger || !CALCOM_WEBHOOK_TRIGGERS.includes(trigger)) return null;
  const booking = envelope.payload;
  if (!booking || typeof booking !== 'object' || !booking.uid) return null;
  return { trigger, booking };
}

function humanize(key: string): string {
  const spaced = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function answerText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(answerText).filter((part): part is string => Boolean(part));
    return parts.length ? parts.join(', ') : null;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return answerText(record.value ?? record.optionValue ?? null);
  }
  return null;
}

function toInvitees(people: CalcomPerson[] | undefined): CalendarBookingInvitee[] {
  const seen = new Set<string>();
  const invitees: CalendarBookingInvitee[] = [];
  for (const person of people ?? []) {
    const email = person.email?.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    invitees.push({ name: person.name?.trim() || null, email, timezone: person.timeZone ?? null });
  }
  return invitees;
}

function httpUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function bookingLinks(uid: string, bookerUrl?: string | null) {
  const base = (httpUrl(bookerUrl) ?? 'https://cal.com').replace(/\/+$/, '');
  return {
    cancelUrl: `${base}/booking/${encodeURIComponent(uid)}?cancel=true`,
    rescheduleUrl: `${base}/reschedule/${encodeURIComponent(uid)}`,
  };
}

function webhookStatus(trigger: CalcomWebhookTrigger, status?: string | null): BookingStatus {
  if (trigger === 'BOOKING_CANCELLED') return 'cancelled';
  if (trigger === 'BOOKING_REJECTED') return 'rejected';
  if (trigger === 'BOOKING_REQUESTED') return 'pending';
  return apiStatus(status);
}

function apiStatus(status?: string | null): BookingStatus {
  switch (status?.toLowerCase()) {
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'rejected':
      return 'rejected';
    case 'pending':
      return 'pending';
    default:
      return 'active';
  }
}

/** Calendar event ids Cal.com wrote for this booking, best match first. */
export function calcomCalendarEventIds(
  references: CalcomBookingReference[],
  icsUid?: string | null,
): string[] {
  const ids = references
    .filter((reference) => reference.type && CALENDAR_REFERENCE_TYPES.has(reference.type))
    .map((reference) => reference.eventUid?.trim())
    .filter((id): id is string => Boolean(id));
  if (icsUid?.trim()) ids.push(icsUid.trim());
  return Array.from(new Set(ids));
}

export function normalizeCalcomWebhookBooking(
  parsed: ParsedCalcomWebhook,
  references: CalcomBookingReference[] = [],
): NormalizedBooking {
  const { trigger, booking } = parsed;
  const uid = booking.uid ?? '';
  const formAnswers: CalendarBookingAnswer[] = [];
  for (const [key, field] of Object.entries(booking.responses ?? {})) {
    if (!field || field.isHidden || STANDARD_FIELDS.has(key)) continue;
    const answer = answerText(field.value);
    if (!answer) continue;
    formAnswers.push({ question: humanize(field.label || key), answer });
  }
  const location = booking.location?.trim() || null;
  const meetingUrl =
    httpUrl(booking.videoCallData?.url) ??
    extractMeetingUrlFromText([location]) ??
    httpUrl(location) ??
    httpUrl(booking.metadata?.videoCallUrl);

  return {
    provider: 'calcom',
    externalBookingId: uid,
    externalEventTypeId:
      booking.eventTypeId !== null && booking.eventTypeId !== undefined
        ? String(booking.eventTypeId)
        : null,
    eventTypeName: booking.eventTitle?.trim() || (booking.type ? humanize(booking.type) : null),
    title: booking.title?.trim() || booking.eventTitle?.trim() || 'Cal.com meeting',
    status: webhookStatus(trigger, booking.status),
    startTime: new Date(booking.startTime ?? ''),
    endTime: new Date(booking.endTime ?? ''),
    meetingUrl,
    location: location && !location.startsWith('integrations:') ? location : null,
    invitees: toInvitees(booking.attendees),
    formAnswers,
    ...bookingLinks(uid, booking.bookerUrl),
    cancelReason: booking.cancellationReason ?? booking.rejectionReason ?? null,
    rescheduledFromExternalId: booking.rescheduleUid ?? null,
    externalCalendarEventIds: calcomCalendarEventIds(references, booking.iCalUID),
    hostExternalUserIds:
      booking.organizer?.id !== undefined && booking.organizer?.id !== null
        ? [String(booking.organizer.id)]
        : [],
    providerUpdatedAt: null,
  };
}

export function normalizeCalcomApiBooking(
  booking: CalcomApiBooking,
  references: CalcomBookingReference[] = [],
): NormalizedBooking {
  const formAnswers: CalendarBookingAnswer[] = [];
  for (const [key, value] of Object.entries(booking.bookingFieldsResponses ?? {})) {
    if (STANDARD_FIELDS.has(key)) continue;
    const answer = answerText(value);
    if (!answer) continue;
    formAnswers.push({ question: humanize(key), answer });
  }
  const location = booking.location?.trim() || null;
  return {
    provider: 'calcom',
    externalBookingId: booking.uid,
    externalEventTypeId:
      booking.eventType?.id !== undefined
        ? String(booking.eventType.id)
        : booking.eventTypeId !== undefined
          ? String(booking.eventTypeId)
          : null,
    eventTypeName: booking.eventType?.slug ? humanize(booking.eventType.slug) : null,
    title: booking.title?.trim() || 'Cal.com meeting',
    status: apiStatus(booking.status),
    startTime: new Date(booking.start),
    endTime: new Date(booking.end),
    meetingUrl:
      extractMeetingUrlFromText([location, booking.meetingUrl]) ??
      httpUrl(location) ??
      httpUrl(booking.meetingUrl),
    location: location && !location.startsWith('integrations:') ? location : null,
    invitees: toInvitees(booking.attendees),
    formAnswers,
    ...bookingLinks(booking.uid),
    cancelReason: booking.cancellationReason ?? null,
    rescheduledFromExternalId: booking.rescheduledFromUid ?? null,
    externalCalendarEventIds: calcomCalendarEventIds(references, booking.icsUid),
    hostExternalUserIds: (booking.hosts ?? [])
      .map((host) => (host.id !== undefined && host.id !== null ? String(host.id) : null))
      .filter((id): id is string => Boolean(id)),
    providerUpdatedAt: booking.updatedAt ? new Date(booking.updatedAt) : null,
  };
}

/** Cal.com bookings without host information are treated as the caller's own. */
export function isCalcomBookingOwnedBy(
  booking: Pick<NormalizedBooking, 'hostExternalUserIds'>,
  externalUserId: string,
): boolean {
  return (
    booking.hostExternalUserIds.length === 0 ||
    booking.hostExternalUserIds.includes(String(externalUserId))
  );
}
