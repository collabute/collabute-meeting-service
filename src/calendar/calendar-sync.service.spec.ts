jest.mock('drizzle-orm', () => ({
  and: jest.fn((...args: unknown[]) => ({ type: 'and', args })),
  eq: jest.fn((...args: unknown[]) => ({ type: 'eq', args })),
  gte: jest.fn((...args: unknown[]) => ({ type: 'gte', args })),
  inArray: jest.fn((...args: unknown[]) => ({ type: 'inArray', args })),
  isNotNull: jest.fn((...args: unknown[]) => ({ type: 'isNotNull', args })),
  lte: jest.fn((...args: unknown[]) => ({ type: 'lte', args })),
  or: jest.fn((...args: unknown[]) => ({ type: 'or', args })),
  sql: jest.fn(),
}));

jest.mock('../database', () => ({
  DrizzleService: class DrizzleService {},
  calendarEvents: {
    id: 'id',
    organizationId: 'organization_id',
    provider: 'provider',
    externalEventId: 'external_event_id',
    materialChangeVersion: 'material_change_version',
    userId: 'user_id',
    startTime: 'start_time',
    endTime: 'end_time',
    isDismissed: 'is_dismissed',
  },
  calendarBookings: {
    userId: 'booking_user_id',
    matchedCalendarEventId: 'matched_calendar_event_id',
    fallbackCalendarEventId: 'fallback_calendar_event_id',
    externalBookingId: 'external_booking_id',
  },
  calendarSyncState: {
    $inferInsert: {},
    $inferSelect: {},
    id: 'sync_state_id',
    organizationId: 'organization_id',
    provider: 'provider',
    userId: 'user_id',
    watchChannelId: 'watch_channel_id',
    nextSyncAt: 'next_sync_at',
    watchExpiresAt: 'watch_expires_at',
    watchStatus: 'watch_status',
    watchResourceId: 'watch_resource_id',
    consecutiveErrors: 'consecutive_errors',
  },
}));

jest.mock('../websocket/websocket.service', () => ({
  WebSocketService: class WebSocketService {},
}));

import { gte, lte, sql } from 'drizzle-orm';
import { CalendarSyncService } from './calendar-sync.service';
import { CALENDAR_FRESHNESS } from './calendar.constants';
import type { GoogleCalendarEvent } from './calendar.types';

describe('CalendarSyncService watch flow', () => {
  const buildService = () => {
    const db = {
      select: jest.fn(),
      update: jest.fn(),
      insert: jest.fn(),
      delete: jest.fn(),
      transaction: jest.fn(),
    };

    const drizzle = {
      db,
    };

    const configService = {
      get: jest.fn((key: string): string | undefined => {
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

    const captureOutbox = {
      cancelProviderEvent: jest.fn(),
      cancelProviderEvents: jest.fn(),
      reserveCalendarPlan: jest.fn(),
    };

    const service = new CalendarSyncService(
      drizzle as never,
      configService as never,
      wsService as never,
      calendarAvatarService as never,
      captureOutbox as never,
    );

    return {
      service,
      db,
      configService,
      wsService,
      captureOutbox,
    };
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('uses the explicit public HTTPS base for Google watch callbacks', async () => {
    const { service, configService } = buildService();
    configService.get.mockImplementation((key: string) => {
      if (key === 'CALENDAR_WEBHOOK_BASE_URL') return 'https://api.collabute.ai';
      if (key === 'API_GATEWAY_URL') {
        return 'http://collabute-gateway.railway.internal:8080';
      }
      if (key === 'APP_URL') {
        return 'http://collabute-meeting-service.railway.internal:3001';
      }
      if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
      return undefined;
    });
    const internals = service as unknown as {
      getAccessToken: (userId: string) => Promise<string | null>;
      getSyncState: (userId: string) => Promise<unknown>;
      finalizeActiveSyncState: (...args: unknown[]) => Promise<unknown>;
    };
    jest.spyOn(internals, 'getAccessToken').mockResolvedValue('access-token');
    jest.spyOn(internals, 'getSyncState').mockResolvedValue(null);
    jest.spyOn(internals, 'finalizeActiveSyncState').mockResolvedValue({
      watchChannelId: 'channel-1',
      watchResourceId: 'resource-1',
      watchStatus: 'active',
    });
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'channel-1', resourceId: 'resource-1' }),
    } as Response);

    await service.registerGoogleWatch('user-1', 'org-1');

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events/watch',
      expect.objectContaining({
        body: expect.stringContaining('https://api.collabute.ai/api/calendar/webhooks/google'),
      }),
    );
  });

  it('accepts a matching webhook and queues one sync', async () => {
    const { service, wsService } = buildService();
    jest.spyOn(service as never, 'admitWebhook').mockResolvedValue({
      accepted: true,
      state: {
        userId: 'user-1',
        organizationId: 'org-1',
        watchResourceUri: 'https://resource.example',
      },
    } as never);
    const syncSpy = jest.spyOn(service, 'syncUserCalendar').mockResolvedValue({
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

    expect(syncSpy).toHaveBeenCalledWith('user-1', 'org-1', 'google');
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
    const { service } = buildService();
    jest.spyOn(service as never, 'admitWebhook').mockResolvedValue({
      accepted: true,
      state: { userId: 'user-1', organizationId: 'org-1' },
    } as never);
    const syncSpy = jest.spyOn(service, 'syncUserCalendar').mockImplementation(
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
    const { service } = buildService();
    jest.spyOn(service as never, 'admitWebhook').mockResolvedValue({
      accepted: false,
      reason: 'token',
    } as never);
    const syncSpy = jest.spyOn(service, 'syncUserCalendar');

    const result = await service.handleGoogleWebhookNotification({
      channelId: 'channel-1',
      resourceId: 'resource-1',
    });

    expect(result).toEqual({ accepted: false, queued: false });
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('does not queue a Google callback when disconnect disabled the row before lock admission', async () => {
    const { service, db } = buildService();
    const update = jest.fn();
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  id: 'sync-1',
                  userId: 'user-1',
                  organizationId: 'org-1',
                  provider: 'google',
                  watchStatus: 'disabled',
                  watchVerificationToken: 'token-1',
                  watchResourceId: 'resource-1',
                },
              ]),
            }),
          }),
        }),
      }),
      update,
    };
    db.transaction.mockImplementation(async (callback: (value: unknown) => Promise<unknown>) =>
      callback(tx),
    );
    const queueSpy = jest.spyOn(service as never, 'queueWebhookSync');

    await expect(
      service.handleGoogleWebhookNotification({
        channelId: 'channel-1',
        resourceId: 'resource-1',
        channelToken: 'token-1',
      }),
    ).resolves.toEqual({ accepted: false, queued: false });

    expect(update).not.toHaveBeenCalled();
    expect(queueSpy).not.toHaveBeenCalled();
  });

  it('admits a current Google callback without rewriting provider state to active', async () => {
    const { service, db } = buildService();
    const state = {
      id: 'sync-1',
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google',
      watchStatus: 'error',
      watchVerificationToken: 'token-1',
      watchResourceId: 'resource-1',
      watchResourceUri: null,
    };
    const returning = jest.fn().mockResolvedValue([{ ...state, lastWebhookAt: new Date() }]);
    const where = jest.fn().mockReturnValue({ returning });
    const set = jest.fn().mockReturnValue({ where });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([state]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({ set }),
    };
    db.transaction.mockImplementation(async (callback: (value: unknown) => Promise<unknown>) =>
      callback(tx),
    );
    jest.spyOn(service as never, 'queueWebhookSync').mockReturnValue(true as never);

    await expect(
      service.handleGoogleWebhookNotification({
        channelId: 'channel-1',
        resourceId: 'resource-1',
        resourceUri: 'https://resource.example',
        channelToken: 'token-1',
      }),
    ).resolves.toEqual({ accepted: true, queued: true, userId: 'user-1' });

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        lastWebhookAt: expect.any(Date),
        watchResourceUri: 'https://resource.example',
      }),
    );
    expect(set.mock.calls[0][0]).not.toHaveProperty('watchStatus');
  });

  it('does not queue an Outlook callback when the active-state update fence is lost', async () => {
    const { service, db } = buildService();
    const returning = jest.fn().mockResolvedValue([]);
    const where = jest.fn().mockReturnValue({ returning });
    const set = jest.fn().mockReturnValue({ where });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  id: 'sync-1',
                  userId: 'user-1',
                  organizationId: 'org-1',
                  provider: 'outlook',
                  watchStatus: 'active',
                  watchVerificationToken: 'client-state-1',
                  watchResourceUri: 'me/events',
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({ set }),
    };
    db.transaction.mockImplementation(async (callback: (value: unknown) => Promise<unknown>) =>
      callback(tx),
    );
    const queueSpy = jest.spyOn(service as never, 'queueWebhookSync');

    await expect(
      service.handleMicrosoftWebhookNotification({
        value: [
          {
            subscriptionId: 'subscription-1',
            clientState: 'client-state-1',
            changeType: 'updated',
          },
        ],
      }),
    ).resolves.toEqual({ success: true, queued: false });

    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ watchStatus: 'active' }));
    expect(queueSpy).not.toHaveBeenCalled();
  });

  it('compensates a newly created Google watch when disconnect wins persistence', async () => {
    const { service } = buildService();
    jest.spyOn(service as never, 'getAccessToken').mockResolvedValue('google-token' as never);
    jest.spyOn(service as never, 'getSyncState').mockResolvedValue(null as never);
    jest.spyOn(service as never, 'finalizeActiveSyncState').mockResolvedValue(null as never);
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'new-channel', resourceId: 'new-resource' }),
      } as Response)
      .mockResolvedValueOnce({ ok: true, status: 204 } as Response);

    await expect(service.registerGoogleWatch('user-1', 'org-1')).rejects.toThrow(
      'Google calendar connection disabled during watch registration',
    );

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/calendar/v3/channels/stop',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ id: 'new-channel', resourceId: 'new-resource' }),
      }),
    );
  });

  it('compensates a newly created Outlook subscription when disconnect wins persistence', async () => {
    const { service } = buildService();
    jest.spyOn(service as never, 'getAccessToken').mockResolvedValue('outlook-token' as never);
    jest.spyOn(service as never, 'getSyncState').mockResolvedValue(null as never);
    jest.spyOn(service as never, 'finalizeActiveSyncState').mockResolvedValue(null as never);
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'subscription/new' }),
      } as Response)
      .mockResolvedValueOnce({ ok: true, status: 204 } as Response);

    await expect(service.registerOutlookWatch('user-1', 'org-1')).rejects.toThrow(
      'Outlook calendar connection disabled during watch registration',
    );

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://graph.microsoft.com/v1.0/subscriptions/subscription%2Fnew',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('keeps the disabled fence and redacts compensation transport failures', async () => {
    const { service } = buildService();
    jest.spyOn(service as never, 'getAccessToken').mockResolvedValue('secret-token' as never);
    jest.spyOn(service as never, 'getSyncState').mockResolvedValue(null as never);
    const finalize = jest
      .spyOn(service as never, 'finalizeActiveSyncState')
      .mockResolvedValue(null as never);
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'new-channel', resourceId: 'new-resource' }),
      } as Response)
      .mockRejectedValueOnce(new Error('secret-token provider-body'));
    const warn = jest
      .spyOn(
        (service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
        'warn',
      )
      .mockImplementation();

    await expect(service.registerGoogleWatch('user-1', 'org-1')).rejects.toThrow(
      'Google calendar connection disabled during watch registration',
    );

    expect(finalize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('compensating watch stop failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('provider-body');
  });

  it('renews when the calendar is stale and watch renewal is requested', async () => {
    const { service } = buildService();
    const staleSyncState = {
      lastSyncAt: new Date(Date.now() - CALENDAR_FRESHNESS.generalMaxStalenessMs - 10_000),
      lastWebhookAt: null,
      watchExpiresAt: new Date(Date.now() + CALENDAR_FRESHNESS.watchRenewalBufferMs - 1000),
      watchStatus: 'active',
    };

    jest.spyOn(service as never, 'getSyncState').mockResolvedValue(staleSyncState as never);
    const registerSpy = jest.spyOn(service, 'registerGoogleWatch').mockResolvedValue({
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
    const bookingWhere = jest.fn().mockResolvedValue([]);

    db.select
      .mockReturnValueOnce({ from })
      .mockReturnValueOnce({ from: jest.fn().mockReturnValue({ where: bookingWhere }) });

    const events = await service.getUpcomingEvents('user-1', 60);

    expect(events).toEqual([inProgressEvent]);
    expect(bookingWhere).toHaveBeenCalledTimes(1);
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

  it('delegates Google provider cancellations to the atomic tombstone outbox boundary', async () => {
    const { service, captureOutbox, db } = buildService();
    captureOutbox.cancelProviderEvent.mockResolvedValue({
      calendarEventId: 'event-1',
      commandId: 'command-1',
      materialChangeVersion: 2,
      tombstoned: true,
    });
    jest
      .spyOn(service as never, 'withActiveProviderConnection')
      .mockImplementation((async (...args: unknown[]) =>
        (args[3] as (tx: unknown) => Promise<unknown>)({})) as never);

    const result = await (
      service as unknown as {
        upsertGoogleCalendarEvent: (
          userId: string,
          organizationId: string,
          event: { id: string; status: string },
          accessToken: string,
        ) => Promise<string>;
      }
    ).upsertGoogleCalendarEvent(
      'user-1',
      'org-1',
      { id: 'external-1', status: 'cancelled' },
      'access-token',
    );

    expect(result).toBe('deleted');
    expect(captureOutbox.cancelProviderEvent).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google',
      externalEventId: 'external-1',
      reason: 'PROVIDER_CANCELLED',
    });
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('fails closed when a Google cancellation arrives without organization identity', async () => {
    const { service, captureOutbox } = buildService();

    await expect(
      (
        service as unknown as {
          upsertGoogleCalendarEvent: (
            userId: string,
            organizationId: undefined,
            event: { id: string; status: string },
            accessToken: string,
          ) => Promise<string>;
        }
      ).upsertGoogleCalendarEvent(
        'user-1',
        undefined,
        { id: 'external-1', status: 'cancelled' },
        'access-token',
      ),
    ).rejects.toThrow('Google calendar cancellation requires organization identity');
    expect(captureOutbox.cancelProviderEvent).not.toHaveBeenCalled();
  });

  it('revives a retained Google tombstone monotonically when the provider event is live again', async () => {
    const { service, captureOutbox } = buildService();
    const set = jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue({ rowCount: 1 }) });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  id: 'event-1',
                  organizationId: 'org-1',
                  isDismissed: true,
                  eventStatus: 'cancelled',
                  materialChangeVersion: 4,
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({ set }),
      insert: jest.fn(),
    };
    jest
      .spyOn(service as never, 'withActiveProviderConnection')
      .mockImplementation((async (...args: unknown[]) =>
        (args[3] as (transaction: unknown) => Promise<unknown>)(tx)) as never);

    const result = await (
      service as unknown as {
        upsertGoogleCalendarEvent: (
          userId: string,
          organizationId: string,
          event: GoogleCalendarEvent,
          accessToken: string,
        ) => Promise<string>;
      }
    ).upsertGoogleCalendarEvent(
      'user-1',
      'org-1',
      {
        id: 'external-1',
        status: 'confirmed',
        summary: 'Restored meeting',
        start: { dateTime: '2026-07-11T10:00:00.000Z' },
        end: { dateTime: '2026-07-11T11:00:00.000Z' },
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        organizer: { self: true },
      } as GoogleCalendarEvent,
      'access-token',
    );

    expect(result).toBe('updated');
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        eventStatus: 'confirmed',
        isDismissed: false,
        materialChangedAt: expect.any(Date),
      }),
    );
    expect(set.mock.calls[0][0]).toHaveProperty('materialChangeVersion');
    expect(captureOutbox.reserveCalendarPlan).toHaveBeenCalledWith(
      tx,
      { id: 'event-1', organizationId: 'org-1', materialChangeVersion: 5 },
      expect.any(Date),
    );
  });

  it('atomically reserves PLAN when a supported Google meeting materially changes', async () => {
    const { service, captureOutbox } = buildService();
    const set = jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue({ rowCount: 1 }) });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  id: 'event-1',
                  organizationId: 'org-1',
                  isDismissed: false,
                  eventStatus: 'confirmed',
                  materialFingerprint: 'previous-fingerprint',
                  materialChangeVersion: 2,
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({ set }),
      insert: jest.fn(),
    };
    jest
      .spyOn(service as never, 'withActiveProviderConnection')
      .mockImplementation((async (...args: unknown[]) =>
        (args[3] as (transaction: unknown) => Promise<unknown>)(tx)) as never);

    await (
      service as unknown as {
        upsertGoogleCalendarEvent: (
          userId: string,
          organizationId: string,
          event: GoogleCalendarEvent,
          accessToken: string,
        ) => Promise<string>;
      }
    ).upsertGoogleCalendarEvent(
      'user-1',
      'org-1',
      {
        id: 'external-1',
        status: 'confirmed',
        summary: 'Capture me',
        start: { dateTime: '2026-07-11T10:00:00.000Z' },
        end: { dateTime: '2026-07-11T11:00:00.000Z' },
        hangoutLink: 'https://meet.google.com/abc-defg-hij?authuser=1',
        organizer: { self: true },
        attendees: [{ email: 'self@example.com', self: true, responseStatus: 'accepted' }],
      } as GoogleCalendarEvent,
      'access-token',
    );

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingPlatform: 'GOOGLE_MEET',
        organizerIsSelf: true,
        selfResponseStatus: 'accepted',
        materialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        materialChangeVersion: 3,
        materialChangedAt: expect.any(Date),
      }),
    );
    expect(captureOutbox.reserveCalendarPlan).toHaveBeenCalledWith(
      tx,
      { id: 'event-1', organizationId: 'org-1', materialChangeVersion: 3 },
      expect.any(Date),
    );
  });

  it('inserts a new supported event and reserves its first PLAN in the same transaction', async () => {
    const { service, captureOutbox } = buildService();
    const returning = jest.fn().mockResolvedValue([{ id: 'event-new' }]);
    const values = jest.fn().mockReturnValue({ returning });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ for: jest.fn().mockResolvedValue([]) }),
          }),
        }),
      }),
      update: jest.fn(),
      insert: jest.fn().mockReturnValue({ values }),
    };
    jest
      .spyOn(service as never, 'withActiveProviderConnection')
      .mockImplementation((async (...args: unknown[]) =>
        (args[3] as (transaction: unknown) => Promise<unknown>)(tx)) as never);

    await (
      service as unknown as {
        upsertGoogleCalendarEvent: (
          userId: string,
          organizationId: string,
          event: GoogleCalendarEvent,
          accessToken: string,
        ) => Promise<string>;
      }
    ).upsertGoogleCalendarEvent(
      'user-1',
      'org-1',
      {
        id: 'external-new',
        status: 'confirmed',
        summary: 'New capture',
        start: { dateTime: '2026-07-11T10:00:00.000Z' },
        end: { dateTime: '2026-07-11T11:00:00.000Z' },
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        organizer: { self: true },
      } as GoogleCalendarEvent,
      'access-token',
    );

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        organizationId: 'org-1',
        materialChangeVersion: 1,
        materialChangedAt: expect.any(Date),
        materialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(captureOutbox.reserveCalendarPlan).toHaveBeenCalledWith(
      tx,
      { id: 'event-new', organizationId: 'org-1', materialChangeVersion: 1 },
      expect.any(Date),
    );
  });

  it('does not reserve PLAN for a materially unchanged supported meeting', async () => {
    const { service, captureOutbox } = buildService();
    const startTime = new Date('2026-07-11T10:00:00.000Z');
    const endTime = new Date('2026-07-11T11:00:00.000Z');
    const material = (
      service as unknown as {
        captureMaterial: (input: Record<string, unknown>) => { fingerprint: string };
      }
    ).captureMaterial({
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      startTime,
      endTime,
      organizerIsSelf: true,
      selfResponseStatus: 'accepted',
      eventStatus: 'confirmed',
    });
    const set = jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue({ rowCount: 1 }) });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  id: 'event-1',
                  organizationId: 'org-1',
                  isDismissed: false,
                  eventStatus: 'confirmed',
                  materialFingerprint: material.fingerprint,
                  materialChangeVersion: 5,
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({ set }),
      insert: jest.fn(),
    };
    jest
      .spyOn(service as never, 'withActiveProviderConnection')
      .mockImplementation((async (...args: unknown[]) =>
        (args[3] as (transaction: unknown) => Promise<unknown>)(tx)) as never);

    await (
      service as unknown as {
        upsertGoogleCalendarEvent: (
          userId: string,
          organizationId: string,
          event: GoogleCalendarEvent,
          accessToken: string,
        ) => Promise<string>;
      }
    ).upsertGoogleCalendarEvent(
      'user-1',
      'org-1',
      {
        id: 'external-1',
        status: 'confirmed',
        summary: 'Capture me',
        start: { dateTime: startTime.toISOString() },
        end: { dateTime: endTime.toISOString() },
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        organizer: { self: true },
        attendees: [{ email: 'self@example.com', self: true, responseStatus: 'accepted' }],
      } as GoogleCalendarEvent,
      'access-token',
    );

    expect(set.mock.calls[0][0]).not.toHaveProperty('materialChangeVersion');
    expect(set.mock.calls[0][0]).not.toHaveProperty('materialChangedAt');
    expect(captureOutbox.reserveCalendarPlan).not.toHaveBeenCalled();
  });

  it('preserves a user-dismissed live event and does not reserve PLAN', async () => {
    const { service, captureOutbox } = buildService();
    const set = jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue({ rowCount: 1 }) });
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  id: 'event-1',
                  organizationId: 'org-1',
                  isDismissed: true,
                  eventStatus: 'confirmed',
                  materialFingerprint: 'previous-fingerprint',
                  materialChangeVersion: 2,
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({ set }),
      insert: jest.fn(),
    };
    jest
      .spyOn(service as never, 'withActiveProviderConnection')
      .mockImplementation((async (...args: unknown[]) =>
        (args[3] as (transaction: unknown) => Promise<unknown>)(tx)) as never);

    await (
      service as unknown as {
        upsertGoogleCalendarEvent: (
          userId: string,
          organizationId: string,
          event: GoogleCalendarEvent,
          accessToken: string,
        ) => Promise<string>;
      }
    ).upsertGoogleCalendarEvent(
      'user-1',
      'org-1',
      {
        id: 'external-1',
        status: 'confirmed',
        summary: 'Dismissed meeting',
        start: { dateTime: '2026-07-11T10:00:00.000Z' },
        end: { dateTime: '2026-07-11T11:00:00.000Z' },
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        organizer: { self: true },
      } as GoogleCalendarEvent,
      'access-token',
    );

    expect(set).toHaveBeenCalledWith(expect.objectContaining({ isDismissed: true }));
    expect(set.mock.calls[0][0]).not.toHaveProperty('materialChangeVersion');
    expect(captureOutbox.reserveCalendarPlan).not.toHaveBeenCalled();
  });

  it('fingerprints canonical Meet and Zoom material deterministically', () => {
    const { service } = buildService();
    const captureMaterial = (
      service as unknown as {
        captureMaterial: (input: Record<string, unknown>) => {
          fingerprint: string;
          meetingUrl: string;
          meetingPlatform: string;
        } | null;
      }
    ).captureMaterial.bind(service);
    const common = {
      startTime: new Date('2026-07-11T10:00:00.000Z'),
      endTime: new Date('2026-07-11T11:00:00.000Z'),
      organizerIsSelf: true,
      selfResponseStatus: 'ACCEPTED',
      eventStatus: 'CONFIRMED',
    };

    const meetA = captureMaterial({
      ...common,
      meetingUrl: 'https://meet.google.com/ABC-DEFG-HIJ?authuser=1',
    });
    const meetB = captureMaterial({
      ...common,
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
    });
    const zoom = captureMaterial({
      ...common,
      meetingUrl: 'https://acme.zoom.us/j/123456789?utm=x&pwd=secret#fragment',
    });

    expect(meetA).toEqual(meetB);
    expect(zoom).toEqual(
      expect.objectContaining({
        meetingPlatform: 'ZOOM',
        meetingUrl: 'https://acme.zoom.us/j/123456789?pwd=secret',
      }),
    );
  });

  it('refuses a provider mutation after disconnect has disabled the locked sync row', async () => {
    const { service, db } = buildService();
    const operation = jest.fn();
    const tx = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              for: jest.fn().mockResolvedValue([
                {
                  userId: 'user-1',
                  organizationId: 'org-1',
                  provider: 'google',
                  watchStatus: 'disabled',
                },
              ]),
            }),
          }),
        }),
      }),
    };
    db.transaction.mockImplementation(async (callback: (value: unknown) => Promise<unknown>) =>
      callback(tx),
    );

    const result = await (
      service as unknown as {
        withActiveProviderConnection: (
          userId: string,
          organizationId: string,
          provider: string,
          callback: () => Promise<unknown>,
        ) => Promise<unknown>;
      }
    ).withActiveProviderConnection('user-1', 'org-1', 'google', operation);

    expect(result).toBeNull();
    expect(operation).not.toHaveBeenCalled();
  });

  it('fails closed when disconnect cleanup cannot establish the organization', async () => {
    const { service, captureOutbox, db } = buildService();
    jest.spyOn(service as never, 'getSyncState').mockResolvedValue(null as never);

    await expect(service.cleanupUserCalendarData('user-1', 'google')).rejects.toThrow(
      'Calendar disconnect requires organization identity for google',
    );

    expect(captureOutbox.cancelProviderEvents).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('tombstones provider events and retains disabled sync history on disconnect', async () => {
    const { service, captureOutbox, db } = buildService();
    jest.spyOn(service as never, 'getSyncState').mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'outlook',
    } as never);
    jest.spyOn(service as never, 'stopOutlookWatch').mockResolvedValue(undefined as never);
    const disableSpy = jest
      .spyOn(service as never, 'disableProviderConnection')
      .mockResolvedValue(undefined as never);
    captureOutbox.cancelProviderEvents.mockResolvedValue([]);
    await service.cleanupUserCalendarData('user-1', 'outlook');

    expect(captureOutbox.cancelProviderEvents).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'outlook',
      reason: 'INTEGRATION_DISCONNECTED',
    });
    expect(disableSpy).toHaveBeenCalledWith('user-1', 'org-1', 'outlook', expect.any(Date));
    expect(disableSpy.mock.invocationCallOrder[0]).toBeLessThan(
      captureOutbox.cancelProviderEvents.mock.invocationCallOrder[0],
    );
    expect(db.delete).not.toHaveBeenCalled();
  });
});
