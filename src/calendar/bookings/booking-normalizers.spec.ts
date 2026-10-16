import {
  isCalendlyEventOwnedBy,
  normalizeCalendlyBooking,
  parseCalendlyWebhook,
  type CalendlyScheduledEvent,
} from './calendly.normalizer';
import {
  isCalcomBookingOwnedBy,
  normalizeCalcomApiBooking,
  normalizeCalcomWebhookBooking,
  parseCalcomWebhook,
} from './calcom.normalizer';

const CALENDLY_USER = 'https://api.calendly.com/users/HOSTUSER0001';

// Shapes follow developer.calendly.com (Event resource and invitee webhook payload).
const calendlyEvent: CalendlyScheduledEvent = {
  uri: 'https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2',
  name: '30 Minute Meeting',
  status: 'active',
  start_time: '2026-10-20T15:00:00.000000Z',
  end_time: '2026-10-20T15:30:00.000000Z',
  event_type: 'https://api.calendly.com/event_types/EVTTYPE00001',
  location: {
    type: 'zoom',
    join_url: 'https://calendly.zoom.us/j/9876543210?pwd=xyz',
  },
  updated_at: '2026-10-15T12:00:00.000000Z',
  event_memberships: [{ user: CALENDLY_USER, user_email: 'host@example.com' }],
  calendar_event: { kind: 'google', external_id: 'g8a7b6c5d4e3' },
};

const calendlyWebhook = {
  event: 'invitee.created',
  created_at: '2026-10-15T12:00:01.000000Z',
  created_by: CALENDLY_USER,
  payload: {
    uri: 'https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2/invitees/INVITEE00001',
    email: 'Jane@Example.com',
    name: 'Jane Doe',
    status: 'active',
    timezone: 'America/New_York',
    event: 'https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2',
    created_at: '2026-10-15T12:00:00.000000Z',
    questions_and_answers: [
      { question: 'What should we cover?', answer: 'Pricing for 40 seats', position: 1 },
      { question: 'Company', answer: 'Acme', position: 0 },
    ],
    cancel_url: 'https://calendly.com/cancellations/INVITEE00001',
    reschedule_url: 'https://calendly.com/reschedulings/INVITEE00001',
    rescheduled: false,
    old_invitee: 'https://api.calendly.com/scheduled_events/OLDEVENT0001/invitees/OLDINV000001',
    new_invitee: null,
    scheduled_event: calendlyEvent,
  },
};

describe('Calendly normalizer', () => {
  it('parses invitee webhooks and ignores unrelated events', () => {
    expect(parseCalendlyWebhook(calendlyWebhook)).toEqual(
      expect.objectContaining({ kind: 'invitee.created', scheduledEventUuid: 'GBGBDCAADAEDCRZ2' }),
    );
    expect(
      parseCalendlyWebhook({ event: 'routing_form_submission.created', payload: {} }),
    ).toBeNull();
    expect(parseCalendlyWebhook(null)).toBeNull();
  });

  it('normalizes the scheduled event and invitees into a booking', () => {
    const booking = normalizeCalendlyBooking(calendlyEvent, [calendlyWebhook.payload]);
    expect(booking).toEqual({
      provider: 'calendly',
      externalBookingId: 'GBGBDCAADAEDCRZ2',
      externalEventTypeId: 'EVTTYPE00001',
      eventTypeName: '30 Minute Meeting',
      title: '30 Minute Meeting with Jane Doe',
      status: 'active',
      startTime: new Date('2026-10-20T15:00:00.000Z'),
      endTime: new Date('2026-10-20T15:30:00.000Z'),
      meetingUrl: 'https://calendly.zoom.us/j/9876543210?pwd=xyz',
      location: 'https://calendly.zoom.us/j/9876543210?pwd=xyz',
      invitees: [{ name: 'Jane Doe', email: 'jane@example.com', timezone: 'America/New_York' }],
      formAnswers: [
        { question: 'Company', answer: 'Acme' },
        { question: 'What should we cover?', answer: 'Pricing for 40 seats' },
      ],
      cancelUrl: 'https://calendly.com/cancellations/INVITEE00001',
      rescheduleUrl: 'https://calendly.com/reschedulings/INVITEE00001',
      cancelReason: null,
      rescheduledFromExternalId: 'OLDEVENT0001',
      externalCalendarEventIds: ['g8a7b6c5d4e3'],
      hostExternalUserIds: [CALENDLY_USER],
      providerUpdatedAt: new Date('2026-10-15T12:00:00.000Z'),
    });
    expect(isCalendlyEventOwnedBy(booking, CALENDLY_USER)).toBe(true);
    expect(isCalendlyEventOwnedBy(booking, 'https://api.calendly.com/users/SOMEONEELSE')).toBe(
      false,
    );
  });

  it('marks canceled events cancelled and keeps the cancellation reason', () => {
    const booking = normalizeCalendlyBooking(
      {
        ...calendlyEvent,
        status: 'canceled',
        cancellation: { reason: 'Conflict came up' },
      },
      [{ ...calendlyWebhook.payload, status: 'canceled' }],
    );
    expect(booking.status).toBe('cancelled');
    expect(booking.cancelReason).toBe('Conflict came up');
    expect(booking.invitees).toHaveLength(1);
  });

  it('labels answers per invitee for group events and drops canceled invitees', () => {
    const booking = normalizeCalendlyBooking(calendlyEvent, [
      { ...calendlyWebhook.payload, created_at: '2026-10-15T12:00:00Z' },
      {
        email: 'bob@example.com',
        name: 'Bob',
        status: 'active',
        created_at: '2026-10-15T13:00:00Z',
        questions_and_answers: [{ question: 'Company', answer: 'Bobco', position: 0 }],
      },
      { email: 'gone@example.com', name: 'Gone', status: 'canceled' },
    ]);
    expect(booking.invitees.map((invitee) => invitee.email)).toEqual([
      'jane@example.com',
      'bob@example.com',
    ]);
    expect(booking.formAnswers).toContainEqual({ question: 'Company (Bob)', answer: 'Bobco' });
  });
});

// Shapes follow cal.com/docs webhook payload version 2021-10-20 and API v2 BookingOutput.
const calcomCreated = {
  triggerEvent: 'BOOKING_CREATED',
  createdAt: '2026-10-15T12:00:00.000Z',
  payload: {
    bookerUrl: 'https://cal.com',
    title: 'Strategy Session between Host and Guest',
    startTime: '2026-10-20T10:00:00Z',
    endTime: '2026-10-20T10:30:00Z',
    type: 'strategy-session',
    eventTypeId: 123,
    eventTitle: 'Strategy Session',
    organizer: { id: 42, name: 'Host', email: 'host@example.com', timeZone: 'UTC' },
    attendees: [
      { email: 'Guest@Example.com', name: 'Guest User', timeZone: 'Europe/Berlin' },
      { email: 'additional-guest@example.com', name: 'Additional Guest', timeZone: 'UTC' },
    ],
    responses: {
      name: { label: 'your_name', value: 'Guest User', isHidden: false },
      email: { label: 'email_address', value: 'guest@example.com', isHidden: false },
      location: {
        label: 'location',
        value: { optionValue: '', value: 'integrations:google:meet' },
        isHidden: false,
      },
      notes: { label: 'additional_notes', value: 'Bring the Q3 numbers', isHidden: false },
      companySize: { label: 'Company size', value: '51-200', isHidden: false },
      secret: { label: 'internal', value: 'hidden', isHidden: true },
      guests: { label: 'additional_guests', value: ['additional-guest@example.com'] },
    },
    location: 'integrations:google:meet',
    iCalUID: 'booking-ical-uid@Cal.com',
    uid: 'bk_new_123',
    videoCallData: { type: 'google_video', url: 'https://meet.google.com/abc-defg-hij' },
    metadata: { videoCallUrl: 'https://meet.google.com/abc-defg-hij' },
    status: 'ACCEPTED',
  },
};

describe('Cal.com normalizer', () => {
  it('parses supported triggers only', () => {
    expect(parseCalcomWebhook(calcomCreated)?.trigger).toBe('BOOKING_CREATED');
    expect(parseCalcomWebhook({ triggerEvent: 'MEETING_ENDED', payload: { uid: 'x' } })).toBeNull();
    expect(parseCalcomWebhook({ triggerEvent: 'BOOKING_CREATED', payload: {} })).toBeNull();
  });

  it('normalizes BOOKING_CREATED with references and form answers', () => {
    const parsed = parseCalcomWebhook(calcomCreated)!;
    const booking = normalizeCalcomWebhookBooking(parsed, [
      { type: 'google_meet_video', eventUid: 'not-a-calendar' },
      { type: 'google_calendar', eventUid: 'gcal123event', destinationCalendarId: 'primary' },
    ]);
    expect(booking).toEqual(
      expect.objectContaining({
        provider: 'calcom',
        externalBookingId: 'bk_new_123',
        externalEventTypeId: '123',
        eventTypeName: 'Strategy Session',
        title: 'Strategy Session between Host and Guest',
        status: 'active',
        startTime: new Date('2026-10-20T10:00:00Z'),
        endTime: new Date('2026-10-20T10:30:00Z'),
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        location: null,
        invitees: [
          { name: 'Guest User', email: 'guest@example.com', timezone: 'Europe/Berlin' },
          { name: 'Additional Guest', email: 'additional-guest@example.com', timezone: 'UTC' },
        ],
        formAnswers: [
          { question: 'Additional notes', answer: 'Bring the Q3 numbers' },
          { question: 'Company size', answer: '51-200' },
        ],
        cancelUrl: 'https://cal.com/booking/bk_new_123?cancel=true',
        rescheduleUrl: 'https://cal.com/reschedule/bk_new_123',
        rescheduledFromExternalId: null,
        externalCalendarEventIds: ['gcal123event', 'booking-ical-uid@Cal.com'],
        hostExternalUserIds: ['42'],
      }),
    );
    expect(isCalcomBookingOwnedBy(booking, '42')).toBe(true);
    expect(isCalcomBookingOwnedBy(booking, '7')).toBe(false);
  });

  it('maps cancellation, rejection, request and reschedule triggers', () => {
    const base = calcomCreated.payload;
    const cancelled = normalizeCalcomWebhookBooking({
      trigger: 'BOOKING_CANCELLED',
      booking: { ...base, status: 'CANCELLED', cancellationReason: 'No longer needed' },
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('No longer needed');

    expect(
      normalizeCalcomWebhookBooking({
        trigger: 'BOOKING_REJECTED',
        booking: { ...base, status: 'REJECTED', rejectionReason: 'Busy' },
      }),
    ).toEqual(expect.objectContaining({ status: 'rejected', cancelReason: 'Busy' }));

    expect(
      normalizeCalcomWebhookBooking({
        trigger: 'BOOKING_REQUESTED',
        booking: { ...base, status: 'PENDING' },
      }).status,
    ).toBe('pending');

    const rescheduled = normalizeCalcomWebhookBooking({
      trigger: 'BOOKING_RESCHEDULED',
      booking: { ...base, uid: 'bk_newer', rescheduleUid: 'bk_new_123' },
    });
    expect(rescheduled.status).toBe('active');
    expect(rescheduled.rescheduledFromExternalId).toBe('bk_new_123');
  });

  it('normalizes an API v2 booking', () => {
    const booking = normalizeCalcomApiBooking(
      {
        uid: 'bk_api_1',
        title: 'Consultation',
        status: 'accepted',
        start: '2026-10-21T09:00:00Z',
        end: '2026-10-21T09:45:00Z',
        eventTypeId: 50,
        eventType: { id: 50, slug: 'consultation-call' },
        hosts: [{ id: 42, email: 'host@example.com', name: 'Host' }],
        attendees: [{ name: 'Client', email: 'client@example.com', timeZone: 'UTC' }],
        location: 'https://acme.zoom.us/j/111222333',
        bookingFieldsResponses: {
          name: 'Client',
          email: 'client@example.com',
          goals: 'Migrate off spreadsheets',
          topics: ['billing', 'sso'],
        },
        rescheduledFromUid: 'bk_api_0',
        icsUid: 'ics-uid-1',
        updatedAt: '2026-10-15T10:00:00Z',
      },
      [{ type: 'office365_calendar', eventUid: 'AAMkOutlookId=' }],
    );
    expect(booking).toEqual(
      expect.objectContaining({
        externalBookingId: 'bk_api_1',
        eventTypeName: 'Consultation call',
        status: 'active',
        meetingUrl: 'https://acme.zoom.us/j/111222333',
        formAnswers: [
          { question: 'Goals', answer: 'Migrate off spreadsheets' },
          { question: 'Topics', answer: 'billing, sso' },
        ],
        rescheduledFromExternalId: 'bk_api_0',
        externalCalendarEventIds: ['AAMkOutlookId=', 'ics-uid-1'],
        hostExternalUserIds: ['42'],
        providerUpdatedAt: new Date('2026-10-15T10:00:00Z'),
      }),
    );
    expect(
      normalizeCalcomApiBooking({
        ...booking,
        uid: 'x',
        start: '',
        end: '',
        status: 'pending',
      } as never).status,
    ).toBe('pending');
  });
});
