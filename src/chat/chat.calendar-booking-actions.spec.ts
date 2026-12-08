jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';
import { CALENDLY_PLAN_REQUIRED_MESSAGE } from '../calendar/bookings/booking-actions.service';

type TestService = Pick<ChatService, 'confirmAction'> & {
  executePrepareCreateCalendarEvent: (
    userContext: UserContext,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  executePrepareBookingChange: (
    userContext: UserContext,
    args: Record<string, unknown>,
    kind: 'cancel' | 'reschedule',
  ) => Promise<Record<string, unknown>>;
  checkOutlookCalendarConnection: jest.Mock;
  calendarService: { createEvent: jest.Mock; getEventById: jest.Mock };
  caldavWrites: {
    listWritableCalendars: jest.Mock;
    createEvent: jest.Mock;
    updateEvent: jest.Mock;
    deleteEvent: jest.Mock;
  };
  bookingActions: {
    listConnections: jest.Mock;
    createSchedulingLink: jest.Mock;
    bookMeeting: jest.Mock;
    cancelBooking: jest.Mock;
    resolveBooking: jest.Mock;
  };
  mcpToolBridge: {
    getPosthogStatus: jest.Mock;
    getNotionStatus: jest.Mock;
    listConnectorTools: jest.Mock;
    listMemoryTools: jest.Mock;
  };
  logger: { debug: jest.Mock; error: jest.Mock; log: jest.Mock; warn: jest.Mock };
  redis: {
    del: jest.Mock;
    getJSON: jest.Mock;
    isAvailable: jest.Mock;
    setIfNotExists: jest.Mock;
    setJSON: jest.Mock;
    deleteIfValue: jest.Mock;
  };
};

describe('ChatService CalDAV and booking actions', () => {
  let service: TestService;

  const userContext: UserContext = {
    userId: 'user_1',
    userName: 'User',
    userEmail: 'user@example.com',
    organizationId: 'org_1',
    organizationName: 'Org',
  };

  const mockPendingAction = (pendingId: string, action: Record<string, unknown>) => {
    service.redis.getJSON.mockImplementation((key: string) =>
      Promise.resolve(key === `pending:action:${pendingId}` ? action : null),
    );
  };

  const pendingBase = {
    userId: 'user_1',
    organizationId: 'org_1',
    createdAt: new Date().toISOString(),
  };

  beforeEach(() => {
    service = Object.create(ChatService.prototype) as TestService;
    service.redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      getJSON: jest.fn(),
      del: jest.fn().mockResolvedValue(undefined),
      setIfNotExists: jest.fn().mockResolvedValue(true),
      setJSON: jest.fn().mockResolvedValue(undefined),
      deleteIfValue: jest.fn().mockResolvedValue(undefined),
    };
    service.calendarService = { createEvent: jest.fn(), getEventById: jest.fn() };
    service.caldavWrites = {
      listWritableCalendars: jest.fn().mockResolvedValue([]),
      createEvent: jest.fn(),
      updateEvent: jest.fn(),
      deleteEvent: jest.fn(),
    };
    service.bookingActions = {
      listConnections: jest.fn().mockResolvedValue([]),
      createSchedulingLink: jest.fn(),
      bookMeeting: jest.fn(),
      cancelBooking: jest.fn(),
      resolveBooking: jest.fn(),
    };
    service.mcpToolBridge = {
      getPosthogStatus: jest
        .fn()
        .mockResolvedValue({ isConnected: false, status: 'not_connected' }),
      getNotionStatus: jest.fn().mockResolvedValue({ isConnected: false, status: 'not_connected' }),
      listConnectorTools: jest.fn().mockResolvedValue([]),
      listMemoryTools: jest.fn().mockResolvedValue([]),
    };
    service.logger = { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), log: jest.fn() };
  });

  it('prepares a CalDAV event when Outlook is not connected', async () => {
    service.checkOutlookCalendarConnection = jest.fn().mockResolvedValue({ isConnected: false });
    service.caldavWrites.listWritableCalendars.mockResolvedValue([
      {
        id: 'cal_1',
        accountId: 'acc_1',
        name: 'Home',
        isDefaultForWrites: true,
        timezone: 'Europe/Berlin',
      },
    ]);

    const preview = await service.executePrepareCreateCalendarEvent(userContext, {
      title: 'Dentist',
      startTime: '2026-10-20T08:00:00Z',
      endTime: '2026-10-20T09:00:00Z',
    });

    expect(preview).toMatchObject({
      type: 'calendar_event_preview',
      action: 'create',
      provider: 'caldav',
      calendarName: 'Home',
      pendingId: 'mock-id',
      event: { title: 'Dentist', timeZone: 'Europe/Berlin' },
      requiresConfirmation: true,
    });
    expect(service.redis.setJSON).toHaveBeenCalledWith(
      'pending:action:mock-id',
      expect.objectContaining({
        action: 'create_calendar_event',
        payload: expect.objectContaining({ provider: 'caldav', calendarId: 'cal_1' }),
      }),
      300,
    );
  });

  it('executes a confirmed CalDAV create through CaldavWriteService', async () => {
    const event = {
      calendarEventId: 'evt_1',
      externalEventId: 'cal_1:uid',
      calendar: { id: 'cal_1', name: 'Home' },
      title: 'Dentist',
      startTime: '2026-10-20T08:00:00.000Z',
      endTime: '2026-10-20T09:00:00.000Z',
      location: null,
      description: null,
      attendees: [],
    };
    service.caldavWrites.createEvent.mockResolvedValue({ ok: true, event });
    mockPendingAction('pending-caldav', {
      ...pendingBase,
      action: 'create_calendar_event',
      payload: {
        provider: 'caldav',
        calendarId: 'cal_1',
        calendarName: 'Home',
        title: 'Dentist',
        startTime: event.startTime,
        endTime: event.endTime,
      },
    });

    const result = await service.confirmAction(userContext, 'pending-caldav', true);

    expect(result).toMatchObject({
      type: 'calendar_executed',
      action: 'create',
      provider: 'caldav',
      calendarName: 'Home',
      event,
      continuation: { state: 'succeeded' },
    });
    expect(service.calendarService.createEvent).not.toHaveBeenCalled();
    expect(service.caldavWrites.createEvent).toHaveBeenCalledWith(
      'user_1',
      'org_1',
      expect.objectContaining({ calendarId: 'cal_1', title: 'Dentist' }),
    );
  });

  it('returns the scheduling link after confirming create_scheduling_link', async () => {
    service.bookingActions.listConnections.mockResolvedValue([{ provider: 'calendly' }]);
    service.bookingActions.createSchedulingLink.mockResolvedValue({
      ok: true,
      schedulingUrl: 'https://calendly.com/d/abc-123',
      singleUse: true,
    });
    mockPendingAction('pending-link', {
      ...pendingBase,
      action: 'booking_action',
      payload: {
        provider: 'calendly',
        kind: 'create_scheduling_link',
        eventTypeId: 'https://api.calendly.com/event_types/ET1',
        eventTypeName: '30 Minute Meeting',
        singleUse: true,
      },
    });

    const result = await service.confirmAction(userContext, 'pending-link', true);

    expect(result).toMatchObject({
      type: 'booking_executed',
      action: 'create_scheduling_link',
      provider: 'calendly',
      schedulingUrl: 'https://calendly.com/d/abc-123',
      singleUse: true,
      continuation: { state: 'succeeded' },
    });
  });

  it('reports the paid-plan fallback without retry when Calendly refuses booking', async () => {
    service.bookingActions.listConnections.mockResolvedValue([{ provider: 'calendly' }]);
    service.bookingActions.bookMeeting.mockResolvedValue({
      ok: false,
      code: 'plan_required',
      error: CALENDLY_PLAN_REQUIRED_MESSAGE,
      retryable: false,
    });
    mockPendingAction('pending-book', {
      ...pendingBase,
      action: 'booking_action',
      payload: {
        provider: 'calendly',
        kind: 'book_meeting',
        eventTypeId: 'https://api.calendly.com/event_types/ET1',
        startTime: '2026-10-20T15:00:00.000Z',
        timeZone: 'Europe/Berlin',
        invitee: { name: 'Jane', email: 'jane@example.com' },
      },
    });

    const result = await service.confirmAction(userContext, 'pending-book', true);

    expect(result).toMatchObject({
      type: 'booking_executed',
      action: 'book_meeting',
      code: 'plan_required',
      fallback: 'create_scheduling_link',
      error: CALENDLY_PLAN_REQUIRED_MESSAGE,
      continuation: { state: 'failed', retryable: false, message: CALENDLY_PLAN_REQUIRED_MESSAGE },
    });
  });

  it('rejects booking confirmation when no booking provider is connected', async () => {
    service.bookingActions.listConnections.mockResolvedValue([]);
    mockPendingAction('pending-book-disconnected', {
      ...pendingBase,
      action: 'booking_action',
      payload: {
        provider: 'calendly',
        kind: 'create_scheduling_link',
        eventTypeId: 'https://api.calendly.com/event_types/ET1',
        eventTypeName: '30 Minute Meeting',
        singleUse: true,
      },
    });

    const result = await service.confirmAction(userContext, 'pending-book-disconnected', true);

    expect(result).toMatchObject({
      error: 'No booking tool (Calendly or Cal.com) is connected.',
    });
    expect(service.bookingActions.createSchedulingLink).not.toHaveBeenCalled();
  });

  it('shares the Calendly reschedule link without creating a pending action', async () => {
    service.bookingActions.resolveBooking.mockResolvedValue({
      id: 'bk_1',
      provider: 'calendly',
      status: 'active',
      title: 'Intro',
      startTime: new Date('2026-10-20T15:00:00Z'),
      endTime: new Date('2026-10-20T15:30:00Z'),
      rescheduleUrl: 'https://calendly.com/reschedulings/abc',
      eventTypeName: null,
    });

    const result = await service.executePrepareBookingChange(
      userContext,
      { eventId: 'evt_1' },
      'reschedule',
    );

    expect(result).toEqual({
      type: 'booking_reschedule_link',
      provider: 'calendly',
      bookingId: 'bk_1',
      bookingTitle: 'Intro',
      currentStartTime: '2026-10-20T15:00:00.000Z',
      rescheduleUrl: 'https://calendly.com/reschedulings/abc',
    });
    expect(service.redis.setJSON).not.toHaveBeenCalled();
  });

  it('prepares a destructive cancel preview for a booked meeting', async () => {
    service.bookingActions.resolveBooking.mockResolvedValue({
      id: 'bk_2',
      provider: 'calcom',
      status: 'active',
      title: 'Consultation',
      startTime: new Date('2026-10-21T09:00:00Z'),
      endTime: new Date('2026-10-21T09:45:00Z'),
      eventTypeName: 'Consultation call',
    });

    const result = await service.executePrepareBookingChange(
      userContext,
      { eventId: 'evt_2', reason: 'Conflict' },
      'cancel',
    );

    expect(result).toEqual({
      type: 'booking_action_preview',
      pendingId: 'mock-id',
      action: 'cancel',
      provider: 'calcom',
      eventTypeName: 'Consultation call',
      bookingId: 'bk_2',
      bookingTitle: 'Consultation',
      currentStartTime: '2026-10-21T09:00:00.000Z',
      reason: 'Conflict',
      destructive: true,
      requiresConfirmation: true,
    });
  });
});
