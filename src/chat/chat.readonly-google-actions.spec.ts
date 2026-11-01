jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';

type ReadonlyGoogleActionsTestService = Pick<ChatService, 'confirmAction'> & {
  executeCalendarDateTool: (userContext: UserContext, dateStr?: string) => Promise<Record<string, unknown>>;
  calendarService: {
    createEvent: jest.Mock;
    getEventsForDate: jest.Mock;
    updateEvent: jest.Mock;
  };
  gmailService: {
    sendEmail: jest.Mock;
  };
  mcpToolBridge: {
    getPosthogStatus: jest.Mock;
    getNotionStatus: jest.Mock;
    listConnectorTools: jest.Mock;
    listMemoryTools: jest.Mock;
  };
  logger: {
    debug: jest.Mock;
    error: jest.Mock;
    log: jest.Mock;
    warn: jest.Mock;
  };
  redis: {
    del: jest.Mock;
    getJSON: jest.Mock;
    isAvailable: jest.Mock;
    setIfNotExists: jest.Mock;
    setJSON: jest.Mock;
    deleteIfValue: jest.Mock;
  };
};

describe('ChatService calendar write actions', () => {
  let service: ReadonlyGoogleActionsTestService;

  const userContext: UserContext = {
    userId: 'user_1',
    userName: 'User',
    userEmail: 'user@example.com',
    organizationId: 'org_1',
    organizationName: 'Org',
  };

  // The confirm flow reads several redis keys; only the pending-action key should
  // return the fixture, the retained-result/execution keys must stay empty.
  const mockPendingAction = (pendingId: string, action: Record<string, unknown>) => {
    service.redis.getJSON.mockImplementation((key: string) =>
      Promise.resolve(key === `pending:action:${pendingId}` ? action : null),
    );
  };

  beforeEach(() => {
    service = Object.create(ChatService.prototype) as ReadonlyGoogleActionsTestService;
    service.redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      getJSON: jest.fn(),
      del: jest.fn().mockResolvedValue(undefined),
      setIfNotExists: jest.fn().mockResolvedValue(true),
      setJSON: jest.fn().mockResolvedValue(undefined),
      deleteIfValue: jest.fn().mockResolvedValue(undefined),
    };
    service.calendarService = {
      createEvent: jest.fn(),
      updateEvent: jest.fn(),
      getEventsForDate: jest.fn().mockResolvedValue([]),
    };
    service.gmailService = {
      sendEmail: jest.fn(),
    };
    service.mcpToolBridge = {
      getPosthogStatus: jest.fn().mockResolvedValue({ isConnected: false, status: 'not_connected' }),
      getNotionStatus: jest.fn().mockResolvedValue({ isConnected: false, status: 'not_connected' }),
      listConnectorTools: jest.fn().mockResolvedValue([]),
      listMemoryTools: jest.fn().mockResolvedValue([]),
    };
    service.logger = {
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      log: jest.fn(),
    };
  });

  it('executes confirmAction for Outlook create_calendar_event', async () => {
    const createdEvent = { id: 'evt_1', subject: 'Kickoff' };
    service.calendarService.createEvent.mockResolvedValue(createdEvent);
    mockPendingAction('pending-1', {
      action: 'create_calendar_event',
      userId: 'user_1',
      organizationId: 'org_1',
      createdAt: new Date().toISOString(),
      payload: {
        provider: 'outlook',
        title: 'Kickoff',
        startTime: new Date().toISOString(),
        endTime: new Date(Date.now() + 3600000).toISOString(),
      },
    });

    const result = await service.confirmAction(userContext, 'pending-1', true);

    expect(result).toMatchObject({
      type: 'calendar_executed',
      action: 'create',
      provider: 'outlook',
      event: createdEvent,
    });
    expect(service.calendarService.createEvent).toHaveBeenCalled();
  });

  it('blocks confirmAction for Google update_calendar_event without calling calendar APIs', async () => {
    mockPendingAction('pending-2', {
      action: 'update_calendar_event',
      userId: 'user_1',
      organizationId: 'org_1',
      createdAt: new Date().toISOString(),
      payload: {
        provider: 'google',
        externalEventId: 'evt_1',
        currentValues: {},
        proposedChanges: { title: 'Updated title' },
      },
    });

    const result = await service.confirmAction(userContext, 'pending-2', true);

    expect(result).toMatchObject({
      type: 'calendar_executed',
      action: 'update',
      disabled: true,
    });
    expect(service.calendarService.updateEvent).not.toHaveBeenCalled();
  });

  it('blocks confirmAction for create_email without calling gmail APIs', async () => {
    mockPendingAction('pending-3', {
      action: 'create_email',
      userId: 'user_1',
      organizationId: 'org_1',
      createdAt: new Date().toISOString(),
      payload: {
        to: ['x@example.com'],
        subject: 'Subject',
        body: 'Body',
      },
    });

    const result = await service.confirmAction(userContext, 'pending-3', true);

    expect(result).toMatchObject({
      type: 'email_executed',
      action: 'send',
      disabled: true,
    });
    expect(service.gmailService.sendEmail).not.toHaveBeenCalled();
  });

  it('returns calendar_events type for date-based calendar reads', async () => {
    service.calendarService.getEventsForDate.mockResolvedValue([]);

    const result = await service.executeCalendarDateTool(userContext, 'today');

    expect(result.type).toBe('calendar_events');
    expect(result.events).toEqual([]);
  });
});
