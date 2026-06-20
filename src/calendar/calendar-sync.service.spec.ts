jest.mock('drizzle-orm', () => ({
  and: jest.fn((...args: unknown[]) => ({ type: 'and', args })),
  eq: jest.fn((...args: unknown[]) => ({ type: 'eq', args })),
  gte: jest.fn((...args: unknown[]) => ({ type: 'gte', args })),
  isNotNull: jest.fn((...args: unknown[]) => ({ type: 'isNotNull', args })),
  lte: jest.fn((...args: unknown[]) => ({ type: 'lte', args })),
  or: jest.fn((...args: unknown[]) => ({ type: 'or', args })),
  sql: jest.fn(),
}));

jest.mock('../database', () => ({
  DrizzleService: class DrizzleService {},
  calendarEvents: {
    userId: 'user_id',
    startTime: 'start_time',
    endTime: 'end_time',
    isDismissed: 'is_dismissed',
  },
  calendarSyncState: {
    $inferInsert: {},
    $inferSelect: {},
    userId: 'user_id',
    watchChannelId: 'watch_channel_id',
    nextSyncAt: 'next_sync_at',
    watchExpiresAt: 'watch_expires_at',
    watchStatus: 'watch_status',
    consecutiveErrors: 'consecutive_errors',
  },
}));

jest.mock('../websocket/websocket.service', () => ({
  WebSocketService: class WebSocketService {},
}));

import { gte, lte, sql } from 'drizzle-orm';
import { CalendarSyncService } from './calendar-sync.service';
import { CALENDAR_FRESHNESS } from './calendar.constants';

describe('CalendarSyncService watch flow', () => {
  const buildService = () => {
    const db = {
      select: jest.fn(),
      update: jest.fn(),
      insert: jest.fn(),
      delete: jest.fn(),
    };

    const drizzle = {
      db,
    };

    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        if (key === 'APP_URL') return 'https://app.example';
        return undefined;
      }),
    };

    const wsService = {
      emitCalendarWatchSyncStarted: jest.fn(),
      emitCalendarWatchSyncCompleted: jest.fn(),
    };

    const calendarAvatarService = {
      enrichProfiles: jest.fn().mockResolvedValue([]),
    };

    const service = new CalendarSyncService(
      drizzle as never,
      configService as never,
      wsService as never,
      calendarAvatarService as never,
    );

    return {
      service,
      db,
      configService,
      wsService,
    };
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('accepts a matching webhook and queues one sync', async () => {
    const { service, db, wsService } = buildService();

    db.select.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              userId: 'user-1',
              organizationId: 'org-1',
              watchChannelId: 'channel-1',
              watchResourceId: 'resource-1',
              watchVerificationToken: 'token-1',
              watchResourceUri: 'https://resource.example',
            },
          ]),
        }),
      }),
    });

    jest
      .spyOn(service as never, 'updateSyncState')
      .mockResolvedValue({} as never);
    const syncSpy = jest
      .spyOn(service, 'syncUserCalendar')
      .mockResolvedValue({
        synced: 3,
        created: 1,
        updated: 1,
        deleted: 1,
        errors: [],
      });

    const result = await service.handleGoogleWebhookNotification({
      channelId: 'channel-1',
      resourceId: 'resource-1',
      resourceUri: 'https://resource.example',
      channelToken: 'token-1',
      resourceState: 'exists',
      messageNumber: '7',
    });

    expect(result).toEqual({
      accepted: true,
      queued: true,
      userId: 'user-1',
    });

    await jest.runAllTimersAsync();

    expect(syncSpy).toHaveBeenCalledWith('user-1', 'org-1');
    expect(wsService.emitCalendarWatchSyncStarted).toHaveBeenCalledWith('user-1', {
      userId: 'user-1',
      reason: 'webhook',
      startedAt: expect.any(String),
    });
    expect(wsService.emitCalendarWatchSyncCompleted).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        userId: 'user-1',
        reason: 'webhook',
        created: 1,
        updated: 1,
        deleted: 1,
      }),
    );
  });

  it('dedupes queued webhook syncs for the same user', async () => {
    const { service, db } = buildService();

    db.select.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              userId: 'user-1',
              organizationId: 'org-1',
              watchChannelId: 'channel-1',
              watchResourceId: 'resource-1',
              watchVerificationToken: 'token-1',
              watchResourceUri: 'https://resource.example',
            },
          ]),
        }),
      }),
    });

    jest
      .spyOn(service as never, 'updateSyncState')
      .mockResolvedValue({} as never);
    const syncSpy = jest
      .spyOn(service, 'syncUserCalendar')
      .mockImplementation(
        async () =>
          await new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  synced: 0,
                  created: 0,
                  updated: 0,
                  deleted: 0,
                  errors: [],
                }),
              10,
            ),
          ),
      );

    const first = await service.handleGoogleWebhookNotification({
      channelId: 'channel-1',
      resourceId: 'resource-1',
      channelToken: 'token-1',
    });
    const second = await service.handleGoogleWebhookNotification({
      channelId: 'channel-1',
      resourceId: 'resource-1',
      channelToken: 'token-1',
    });

    expect(first.queued).toBe(true);
    expect(second.queued).toBe(false);

    await jest.runAllTimersAsync();
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a webhook that omits the registered channel token', async () => {
    const { service, db } = buildService();

    db.select.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              userId: 'user-1',
              organizationId: 'org-1',
              watchChannelId: 'channel-1',
              watchResourceId: 'resource-1',
              watchVerificationToken: 'token-1',
              watchResourceUri: 'https://resource.example',
            },
          ]),
        }),
      }),
    });

    const updateSpy = jest.spyOn(service as never, 'updateSyncState');
    const syncSpy = jest.spyOn(service, 'syncUserCalendar');

    const result = await service.handleGoogleWebhookNotification({
      channelId: 'channel-1',
      resourceId: 'resource-1',
    });

    expect(result).toEqual({ accepted: false, queued: false });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('renews when the calendar is stale and watch renewal is requested', async () => {
    const { service } = buildService();
    const staleSyncState = {
      lastSyncAt: new Date(Date.now() - CALENDAR_FRESHNESS.generalMaxStalenessMs - 10_000),
      lastWebhookAt: null,
      watchExpiresAt: new Date(Date.now() + CALENDAR_FRESHNESS.watchRenewalBufferMs - 1000),
      watchStatus: 'active',
    };

    jest
      .spyOn(service as never, 'getSyncState')
      .mockResolvedValue(staleSyncState as never);
    const registerSpy = jest
      .spyOn(service, 'registerGoogleWatch')
      .mockResolvedValue({
        lastSyncAt: staleSyncState.lastSyncAt.toISOString(),
        lastWebhookAt: null,
        watchExpiresAt: staleSyncState.watchExpiresAt.toISOString(),
        watchStatus: 'active',
        ensuredFreshAt: null,
      });
    const syncSpy = jest.spyOn(service, 'syncUserCalendar').mockResolvedValue({
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
      freshness: {
        lastSyncAt: new Date().toISOString(),
        lastWebhookAt: null,
        watchExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        watchStatus: 'active',
        ensuredFreshAt: new Date().toISOString(),
      },
    });
    jest.spyOn(service as never, 'buildFreshnessStatus');

    await service.ensureFreshCalendar('user-1', 'org-1', {
      maxStalenessMs: CALENDAR_FRESHNESS.generalMaxStalenessMs,
      reason: 'calendar-events-read',
      renewWatch: true,
    });

    expect(registerSpy).toHaveBeenCalledWith('user-1', 'org-1');
    expect(syncSpy).toHaveBeenCalledWith('user-1', 'org-1');
  });

  it('includes meetings already in progress in the upcoming events window', async () => {
    const { service, db } = buildService();
    const inProgressEvent = {
      id: 'evt-1',
      title: 'In progress',
      startTime: new Date(Date.now() - 15 * 60 * 1000),
      endTime: new Date(Date.now() + 15 * 60 * 1000),
      isDismissed: false,
      userId: 'user-1',
    };
    const orderBy = jest.fn().mockResolvedValue([inProgressEvent]);
    const where = jest.fn().mockReturnValue({ orderBy });
    const from = jest.fn().mockReturnValue({ where });

    db.select.mockReturnValue({ from });

    const events = await service.getUpcomingEvents('user-1', 60);

    expect(events).toEqual([inProgressEvent]);
    expect(gte).toHaveBeenCalledWith('end_time', expect.any(Date));
    expect(lte).toHaveBeenCalledWith('start_time', expect.any(Date));
  });

  it('classifies Outlook calendar access denial and requests UTC event times', async () => {
    const { service } = buildService();
    const fetchOutlookCalendarEvents = (
      service as unknown as {
        fetchOutlookCalendarEvents: (accessToken: string) => Promise<unknown>;
      }
    ).fetchOutlookCalendarEvents.bind(service);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => '',
    } as Response);

    await expect(fetchOutlookCalendarEvents('access-token')).rejects.toThrow(
      'calendar_unavailable: outlook calendar access denied (401)',
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer access-token',
          Prefer: 'outlook.timezone="UTC"',
        }),
      }),
    );
  });

  it('parses offset-less UTC Microsoft Graph event times as UTC', () => {
    const { service } = buildService();
    const parseMicrosoftGraphDateTime = (
      service as unknown as {
        parseMicrosoftGraphDateTime: (value: {
          dateTime?: string;
          timeZone?: string;
        }) => Date | null;
      }
    ).parseMicrosoftGraphDateTime.bind(service);

    expect(
      parseMicrosoftGraphDateTime({
        dateTime: '2026-06-06T13:30:00.0000000',
        timeZone: 'UTC',
      })?.toISOString(),
    ).toBe('2026-06-06T13:30:00.000Z');
  });

  it('filters disabled calendar providers out of scheduled sync selection', async () => {
    const { service, db } = buildService();
    const where = jest.fn().mockResolvedValue([]);
    const from = jest.fn().mockReturnValue({ where });
    db.select.mockReturnValue({ from });

    await service.getUsersNeedingSync();

    expect(sql).toHaveBeenCalled();
    expect(where).toHaveBeenCalledWith(expect.objectContaining({ type: 'and' }));
  });
});
