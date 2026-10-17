import type { CalendarBooking } from '../../database';
import { BookingApiError } from './booking-api.clients';
import {
  BookingActionsService,
  CALENDLY_PLAN_REQUIRED_MESSAGE,
  pickBookingForReference,
  slotIsAvailable,
} from './booking-actions.service';

function booking(overrides: Partial<CalendarBooking>): CalendarBooking {
  return {
    id: 'bk_1',
    userId: 'user-1',
    organizationId: 'org-1',
    connectionId: 'conn-1',
    provider: 'calcom',
    externalBookingId: 'uid-1',
    externalEventTypeId: null,
    eventTypeName: null,
    title: 'Intro call',
    status: 'active',
    startTime: new Date('2026-10-20T15:00:00Z'),
    endTime: new Date('2026-10-20T15:30:00Z'),
    meetingUrl: null,
    location: null,
    invitees: [],
    formAnswers: [],
    cancelUrl: null,
    rescheduleUrl: 'https://calendly.com/reschedulings/abc',
    cancelReason: null,
    rescheduledFromBookingId: null,
    externalCalendarEventId: null,
    matchedCalendarEventId: null,
    fallbackCalendarEventId: null,
    providerUpdatedAt: null,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-01T00:00:00Z'),
    ...overrides,
  };
}

describe('pickBookingForReference', () => {
  it('prefers a direct booking id, then a live booking linked to the event', () => {
    const direct = booking({ id: 'bk_direct' });
    const cancelled = booking({
      id: 'bk_old',
      status: 'cancelled',
      matchedCalendarEventId: 'evt_1',
      updatedAt: new Date('2026-10-10T00:00:00Z'),
    });
    const live = booking({ id: 'bk_live', matchedCalendarEventId: 'evt_1' });
    const fallback = booking({
      id: 'bk_fallback',
      fallbackCalendarEventId: 'evt_2',
    });

    expect(pickBookingForReference('bk_direct', [live, direct])).toBe(direct);
    expect(pickBookingForReference('evt_1', [cancelled, live])).toBe(live);
    expect(pickBookingForReference('evt_2', [fallback])).toBe(fallback);
    expect(pickBookingForReference('evt_missing', [live])).toBeNull();
  });
});

describe('slotIsAvailable', () => {
  it('matches offered slots to the minute', () => {
    const slots = [{ startTime: '2026-10-20T15:00:00.000Z' }];
    expect(slotIsAvailable('2026-10-20T17:00:00+02:00', slots)).toBe(true);
    expect(slotIsAvailable('2026-10-20T15:30:00Z', slots)).toBe(false);
    expect(slotIsAvailable('not a date', slots)).toBe(false);
  });
});

describe('BookingActionsService', () => {
  const slotStart = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  slotStart.setUTCMinutes(0, 0, 0);

  function build() {
    const connectionRow = {
      id: 'conn-1',
      userId: 'user-1',
      provider: 'calendly',
      status: 'active',
      externalUserId: 'https://api.calendly.com/users/U1',
      webhookStatus: null,
    };
    const limit = jest.fn().mockResolvedValue([connectionRow]);
    const where = jest.fn().mockReturnValue({ limit });
    const db = {
      select: jest.fn().mockReturnValue({ from: jest.fn().mockReturnValue({ where }) }),
    };
    const tokens = { getAccessToken: jest.fn().mockResolvedValue('token') };
    const calendly = {
      listAvailableTimes: jest
        .fn()
        .mockResolvedValue([{ status: 'available', start_time: slotStart.toISOString() }]),
      getEventType: jest.fn().mockResolvedValue({
        uri: 'et',
        locations: [{ kind: 'zoom_conference' }],
      }),
      createInvitee: jest.fn(),
    };
    const calcom = {};
    const bookingSync = { refreshBooking: jest.fn().mockResolvedValue(null) };
    const service = new BookingActionsService(
      { db } as never,
      tokens as never,
      calendly as never,
      calcom as never,
      bookingSync as never,
    );
    return { service, calendly, bookingSync };
  }

  const input = {
    provider: 'calendly' as const,
    eventTypeId: 'https://api.calendly.com/event_types/ET1',
    startTime: slotStart.toISOString(),
    invitee: { name: 'Jane', email: 'jane@example.com' },
    timeZone: 'Europe/Berlin',
  };

  it('returns the paid-plan fallback message when Calendly refuses direct booking', async () => {
    const { service, calendly, bookingSync } = build();
    calendly.createInvitee.mockRejectedValue(new BookingApiError('calendly', 403, '/invitees'));

    await expect(service.bookMeeting('user-1', input)).resolves.toEqual({
      ok: false,
      code: 'plan_required',
      error: CALENDLY_PLAN_REQUIRED_MESSAGE,
      retryable: false,
    });
    expect(calendly.createInvitee).toHaveBeenCalledWith(
      'token',
      expect.objectContaining({ location: { kind: 'zoom_conference' } }),
    );
    expect(bookingSync.refreshBooking).not.toHaveBeenCalled();
  });

  it('refuses a slot that is not offered without calling the booking API', async () => {
    const { service, calendly } = build();
    calendly.listAvailableTimes.mockResolvedValue([]);
    const result = await service.bookMeeting('user-1', input);
    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'slot_unavailable' }));
    expect(calendly.createInvitee).not.toHaveBeenCalled();
  });

  it('books and refreshes the stored booking on success', async () => {
    const { service, calendly, bookingSync } = build();
    calendly.createInvitee.mockResolvedValue({
      uri: 'https://api.calendly.com/scheduled_events/EVT9/invitees/INV1',
      event: 'https://api.calendly.com/scheduled_events/EVT9',
    });
    bookingSync.refreshBooking.mockResolvedValue(booking({ id: 'bk_new', provider: 'calendly' }));
    const result = await service.bookMeeting('user-1', input);
    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        externalBookingId: 'EVT9',
        booking: expect.objectContaining({ bookingId: 'bk_new' }),
      }),
    );
    expect(bookingSync.refreshBooking).toHaveBeenCalledWith('user-1', 'calendly', 'EVT9');
  });

  it('returns a failure for an invalid start time instead of throwing', async () => {
    const { service, calendly } = build();
    await expect(
      service.bookMeeting('user-1', { ...input, startTime: 'next tuesday' }),
    ).resolves.toEqual(expect.objectContaining({ ok: false, code: 'failed' }));
    expect(calendly.listAvailableTimes).not.toHaveBeenCalled();
    expect(calendly.createInvitee).not.toHaveBeenCalled();
  });

  it('does not match an empty event type reference', async () => {
    const { service } = build();
    const providerEventTypes = jest
      .spyOn(
        service as unknown as { providerEventTypes: () => Promise<unknown> },
        'providerEventTypes',
      )
      .mockResolvedValue([
        {
          provider: 'calendly',
          eventTypeId: 'et-1',
          name: 'Intro',
          durationMinutes: 30,
          slug: 'intro',
          bookingUrl: null,
        },
      ]);
    await expect(service.findEventType('user-1', 'calendly', '   ')).resolves.toBeNull();
    await expect(service.findEventType('user-1', 'calendly', 'intro')).resolves.toEqual(
      expect.objectContaining({ eventTypeId: 'et-1' }),
    );
    providerEventTypes.mockRestore();
  });

  it('reports a failure when every connected provider fails to list event types', async () => {
    const { service } = build();
    jest.spyOn(service, 'listConnections').mockResolvedValue([
      { provider: 'calendly', webhookStatus: null },
      { provider: 'calcom', webhookStatus: 'active' },
    ] as never);
    const providerEventTypes = jest
      .spyOn(
        service as unknown as { providerEventTypes: () => Promise<unknown> },
        'providerEventTypes',
      )
      .mockRejectedValue(new BookingApiError('calcom', 500, '/v2/event-types'));

    await expect(service.listEventTypes('user-1')).resolves.toEqual(
      expect.objectContaining({ ok: false }),
    );

    providerEventTypes
      .mockReset()
      .mockRejectedValueOnce(new BookingApiError('calendly', 500, '/event_types'))
      .mockResolvedValueOnce([
        {
          provider: 'calcom',
          eventTypeId: '7',
          name: 'Demo',
          durationMinutes: 15,
          slug: 'demo',
          bookingUrl: null,
        },
      ]);
    await expect(service.listEventTypes('user-1')).resolves.toEqual(
      expect.objectContaining({
        ok: true,
        eventTypes: [expect.objectContaining({ eventTypeId: '7' })],
      }),
    );
  });
});
