import type { CalendarBooking, CalendarEvent } from '../../database';
import { attachBookingDetails, bookingPromptContext } from './booking-details';

function booking(overrides: Partial<CalendarBooking>): CalendarBooking {
  return {
    id: 'bk-1',
    userId: 'user-1',
    organizationId: 'org-1',
    connectionId: 'conn-1',
    provider: 'calendly',
    externalBookingId: 'EVT1',
    externalEventTypeId: null,
    eventTypeName: '30 Minute Meeting',
    title: '30 Minute Meeting with Jane',
    status: 'active',
    startTime: new Date('2026-10-20T15:00:00Z'),
    endTime: new Date('2026-10-20T15:30:00Z'),
    meetingUrl: null,
    location: null,
    invitees: [{ name: 'Jane', email: 'jane@example.com', timezone: null }],
    formAnswers: [{ question: 'Company', answer: 'Acme' }],
    cancelUrl: 'https://calendly.com/cancellations/x',
    rescheduleUrl: 'https://calendly.com/reschedulings/x',
    cancelReason: null,
    rescheduledFromBookingId: null,
    externalCalendarEventId: null,
    matchedCalendarEventId: null,
    fallbackCalendarEventId: null,
    providerUpdatedAt: null,
    createdAt: new Date('2026-10-15T00:00:00Z'),
    updatedAt: new Date('2026-10-15T00:00:00Z'),
    ...overrides,
  };
}

function event(overrides: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: 'evt-real',
    provider: 'google',
    externalEventId: 'google-1',
    title: 'Meeting',
    startTime: new Date('2026-10-20T15:00:00Z'),
    ...overrides,
  } as CalendarEvent;
}

function dbReturning(rows: CalendarBooking[]) {
  const where = jest.fn().mockResolvedValue(rows);
  return {
    db: { select: jest.fn().mockReturnValue({ from: jest.fn().mockReturnValue({ where }) }) },
    where,
  };
}

describe('attachBookingDetails', () => {
  it('adds booking details to the matched calendar event', async () => {
    const { db } = dbReturning([booking({ matchedCalendarEventId: 'evt-real' })]);
    const [result] = await attachBookingDetails(db as never, 'user-1', [event({})]);
    expect(result.booking).toEqual({
      provider: 'calendly',
      bookingId: 'bk-1',
      eventTypeName: '30 Minute Meeting',
      status: 'active',
      invitees: [{ name: 'Jane', email: 'jane@example.com', timezone: null }],
      formAnswers: [{ question: 'Company', answer: 'Acme' }],
      rescheduleUrl: 'https://calendly.com/reschedulings/x',
      cancelUrl: 'https://calendly.com/cancellations/x',
    });
  });

  it('drops a fallback event once its booking matched a real event', async () => {
    const { db } = dbReturning([
      booking({ matchedCalendarEventId: 'evt-real', fallbackCalendarEventId: null }),
    ]);
    const fallback = event({ id: 'evt-fallback', provider: 'calendly', externalEventId: 'EVT1' });
    const results = await attachBookingDetails(db as never, 'user-1', [event({}), fallback]);
    expect(results.map((item) => item.id)).toEqual(['evt-real']);
  });

  it('keeps a live fallback event and leaves unrelated events untouched', async () => {
    const { db } = dbReturning([booking({ fallbackCalendarEventId: 'evt-fallback' })]);
    const fallback = event({ id: 'evt-fallback', provider: 'calendly', externalEventId: 'EVT1' });
    const other = event({ id: 'evt-other', externalEventId: 'google-2' });
    const results = await attachBookingDetails(db as never, 'user-1', [other, fallback]);
    expect(results).toHaveLength(2);
    expect(results[0]).not.toHaveProperty('booking');
    expect(results[1].booking?.bookingId).toBe('bk-1');
  });

  it('skips the query for an empty list', async () => {
    const { db } = dbReturning([]);
    await expect(attachBookingDetails(db as never, 'user-1', [])).resolves.toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('bookingPromptContext', () => {
  it('returns a compact context and null when there is nothing to add', () => {
    expect(bookingPromptContext(booking({}))).toEqual({
      eventType: '30 Minute Meeting',
      bookingFormAnswers: [{ question: 'Company', answer: 'Acme' }],
    });
    expect(bookingPromptContext(booking({ eventTypeName: null, formAnswers: [] }))).toBeNull();
    expect(bookingPromptContext(null)).toBeNull();
  });
});
