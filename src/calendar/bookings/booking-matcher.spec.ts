import {
  matchBookingToCalendarEvent,
  planBookingReconciliation,
  type BookingMatchCandidate,
} from './booking-matcher';

const START = new Date('2026-10-20T15:00:00.000Z');

function candidate(overrides: Partial<BookingMatchCandidate>): BookingMatchCandidate {
  return {
    id: 'evt-1',
    userId: 'user-1',
    provider: 'google',
    externalEventId: 'google-event-1',
    externalCalendarId: 'primary',
    startTime: START,
    meetingUrl: null,
    attendees: [],
    eventStatus: 'confirmed',
    ...overrides,
  };
}

const booking = {
  userId: 'user-1',
  startTime: START,
  externalCalendarEventIds: [] as string[],
  inviteeEmails: ['ada@example.com'],
  meetingUrl: null as string | null,
};

describe('matchBookingToCalendarEvent', () => {
  it('matches by the provider-reported calendar event id first', () => {
    const byId = candidate({
      id: 'by-id',
      externalEventId: 'abc123def456',
      startTime: new Date('2026-10-20T16:00:00Z'),
    });
    const byInvitee = candidate({ id: 'by-invitee', attendees: ['ada@example.com'] });
    const match = matchBookingToCalendarEvent(
      { ...booking, externalCalendarEventIds: ['abc123def456'] },
      [byInvitee, byId],
    );
    expect(match).toEqual({ event: byId, reason: 'external_id' });
  });

  it('matches Google iCalUIDs, recurring instance ids and Outlook ids', () => {
    const google = candidate({ id: 'g', externalEventId: 'h1b2c3d4e5' });
    expect(
      matchBookingToCalendarEvent(
        { ...booking, externalCalendarEventIds: ['h1b2c3d4e5@google.com'] },
        [google],
      )?.event.id,
    ).toBe('g');

    const instance = candidate({ id: 'i', externalEventId: 'series12345_20261020T150000Z' });
    expect(
      matchBookingToCalendarEvent({ ...booking, externalCalendarEventIds: ['series12345'] }, [
        instance,
      ])?.event.id,
    ).toBe('i');

    const outlook = candidate({
      id: 'o',
      provider: 'outlook',
      externalEventId: 'AAMkAGI2TG93AAA=',
    });
    expect(
      matchBookingToCalendarEvent({ ...booking, externalCalendarEventIds: ['AAMkAGI2TG93AAA='] }, [
        outlook,
      ])?.event.id,
    ).toBe('o');
  });

  it('matches CalDAV events by the UID segment of the external id', () => {
    const caldav = candidate({
      id: 'c',
      provider: 'caldav',
      externalCalendarId: 'cal_1',
      externalEventId: 'cal_1:booking-uid@cal.com',
    });
    const match = matchBookingToCalendarEvent(
      { ...booking, inviteeEmails: [], externalCalendarEventIds: ['booking-uid@cal.com'] },
      [caldav],
    );
    expect(match).toEqual({ event: caldav, reason: 'external_id' });
  });

  it('falls back to start within 2 minutes plus a shared invitee', () => {
    const near = candidate({
      id: 'near',
      startTime: new Date(START.getTime() + 90_000),
      attendees: ['ADA@example.com', 'me@example.com'],
    });
    const far = candidate({
      id: 'far',
      startTime: new Date(START.getTime() + 3 * 60_000),
      attendees: ['ada@example.com'],
    });
    expect(matchBookingToCalendarEvent(booking, [far, near])).toEqual({
      event: near,
      reason: 'time_and_invitee',
    });
  });

  it('falls back to the same meeting link within 2 minutes', () => {
    const event = candidate({
      id: 'url',
      attendees: ['someone@else.com'],
      meetingUrl: 'https://acme.zoom.us/j/123456789?pwd=abc#success',
    });
    const match = matchBookingToCalendarEvent(
      { ...booking, meetingUrl: 'https://ACME.zoom.us/j/123456789?pwd=abc' },
      [event],
    );
    expect(match).toEqual({ event, reason: 'time_and_meeting_url' });
  });

  it('never matches across users, fallback rows or cancelled events', () => {
    const otherUser = candidate({ id: 'x', userId: 'user-2', attendees: ['ada@example.com'] });
    const fallback = candidate({
      id: 'f',
      provider: 'calendly',
      externalEventId: 'abc123def456',
      attendees: ['ada@example.com'],
    });
    const cancelled = candidate({
      id: 'z',
      eventStatus: 'cancelled',
      externalEventId: 'abc123def456',
      attendees: ['ada@example.com'],
    });
    expect(
      matchBookingToCalendarEvent({ ...booking, externalCalendarEventIds: ['abc123def456'] }, [
        otherUser,
        fallback,
        cancelled,
      ]),
    ).toBeNull();
  });

  it('returns null when nothing lines up', () => {
    const unrelated = candidate({
      startTime: new Date(START.getTime() + 60 * 60_000),
      attendees: ['ada@example.com'],
    });
    expect(matchBookingToCalendarEvent(booking, [unrelated])).toBeNull();
  });
});

describe('planBookingReconciliation', () => {
  const noCalendar = jest.fn(async () => false);
  const withCalendar = jest.fn(async () => true);

  beforeEach(() => {
    noCalendar.mockClear();
    withCalendar.mockClear();
  });

  it('links a match and retires the fallback so only one event (and bot) remains', async () => {
    await expect(
      planBookingReconciliation({
        status: 'active',
        matchedEventId: 'real-1',
        currentMatchedEventId: null,
        hasFallback: true,
        hasConnectedCalendar: withCalendar,
      }),
    ).resolves.toEqual({
      matchedCalendarEventId: 'real-1',
      upsertFallback: false,
      cancelFallback: true,
      clearFallbackPointer: true,
    });
    expect(withCalendar).not.toHaveBeenCalled();
  });

  it('creates a fallback only for an active booking when no calendar is connected', async () => {
    await expect(
      planBookingReconciliation({
        status: 'active',
        matchedEventId: null,
        currentMatchedEventId: null,
        hasFallback: false,
        hasConnectedCalendar: noCalendar,
      }),
    ).resolves.toEqual(expect.objectContaining({ upsertFallback: true, cancelFallback: false }));

    await expect(
      planBookingReconciliation({
        status: 'active',
        matchedEventId: null,
        currentMatchedEventId: null,
        hasFallback: false,
        hasConnectedCalendar: withCalendar,
      }),
    ).resolves.toEqual(expect.objectContaining({ upsertFallback: false, cancelFallback: false }));

    await expect(
      planBookingReconciliation({
        status: 'pending',
        matchedEventId: null,
        currentMatchedEventId: null,
        hasFallback: false,
        hasConnectedCalendar: noCalendar,
      }),
    ).resolves.toEqual(expect.objectContaining({ upsertFallback: false }));
    expect(noCalendar).toHaveBeenCalledTimes(1);
  });

  it('cancels the fallback (never the matched calendar event) when a booking is cancelled', async () => {
    await expect(
      planBookingReconciliation({
        status: 'cancelled',
        matchedEventId: null,
        currentMatchedEventId: 'real-1',
        hasFallback: true,
        hasConnectedCalendar: noCalendar,
      }),
    ).resolves.toEqual({
      upsertFallback: false,
      cancelFallback: true,
      clearFallbackPointer: false,
    });
  });

  it('unlinks a match that no longer lines up', async () => {
    await expect(
      planBookingReconciliation({
        status: 'active',
        matchedEventId: null,
        currentMatchedEventId: 'real-1',
        hasFallback: false,
        hasConnectedCalendar: withCalendar,
      }),
    ).resolves.toEqual(expect.objectContaining({ matchedCalendarEventId: null }));
  });
});
