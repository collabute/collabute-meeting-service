jest.mock('./calendar-sync.service', () => ({
  CalendarSyncService: class CalendarSyncService {},
}));

jest.mock('./calendar-notification.service', () => ({
  CalendarNotificationService: class CalendarNotificationService {},
}));

jest.mock('./meeting-prep.service', () => ({
  MeetingPrepService: class MeetingPrepService {},
}));

import { HttpException } from '@nestjs/common';
import { CalendarController } from './calendar.controller';
import type { CalendarSyncService } from './calendar-sync.service';
import type { CalendarNotificationService } from './calendar-notification.service';

describe('CalendarController', () => {
  const buildController = () => {
    const calendarSyncService = {
      ensureFreshCalendar: jest.fn(),
      syncUserCalendar: jest.fn(),
      dismissEvent: jest.fn(),
      handleGoogleWebhookNotification: jest.fn(),
      activateCalendarConnection: jest.fn(),
      cleanupUserCalendarData: jest.fn(),
    } as unknown as jest.Mocked<CalendarSyncService>;

    const calendarNotificationService = {
      getUpcomingEventsForUser: jest.fn(),
    } as unknown as jest.Mocked<CalendarNotificationService>;

    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'INTERNAL_SERVICE_KEY') return 'test-internal-key';
        return undefined;
      }),
    };

    const controller = new CalendarController(
      calendarSyncService,
      calendarNotificationService,
      { findByCalendarEvent: jest.fn() } as never,
      { prepareNow: jest.fn(), answerFromDesktop: jest.fn() } as never,
      configService as never,
    );

    return {
      controller,
      calendarSyncService,
      calendarNotificationService,
    };
  };

  const requestUser = {
    id: 'user-1',
    organizationId: 'org-1',
  } as never;

  it('returns freshness metadata when reading calendar events', async () => {
    const { controller, calendarSyncService, calendarNotificationService } = buildController();

    calendarSyncService.ensureFreshCalendar.mockResolvedValue({
      lastSyncAt: '2026-04-19T10:00:00.000Z',
      lastWebhookAt: '2026-04-19T10:01:00.000Z',
      watchExpiresAt: '2026-04-26T10:00:00.000Z',
      watchStatus: 'active',
      ensuredFreshAt: '2026-04-19T10:01:30.000Z',
    });
    calendarNotificationService.getUpcomingEventsForUser.mockResolvedValue([
      {
        id: 'evt-1',
        title: 'Customer sync',
        description: null,
        startTime: new Date('2026-04-19T10:30:00.000Z'),
        endTime: new Date('2026-04-19T11:00:00.000Z'),
        meetingUrl: 'https://meet.google.com/example',
        location: null,
        attendees: ['owner@example.com', 'guest@example.com'],
        attendeeProfiles: [
          {
            email: 'guest@example.com',
            displayName: 'Guest Name',
            avatarUrl: null,
          },
        ],
        isDismissed: false,
      },
    ] as never);

    const result = await controller.getEvents(requestUser, { hoursAhead: 24 });

    expect(calendarSyncService.ensureFreshCalendar).toHaveBeenCalledWith('user-1', 'org-1', {
      maxStalenessMs: 5 * 60 * 1000,
      reason: 'calendar-events-read',
      renewWatch: true,
    });
    expect(result.freshness?.watchStatus).toBe('active');
    expect(result.events[0]?.attendeeProfiles).toEqual([
      {
        email: 'guest@example.com',
        displayName: 'Guest Name',
        avatarUrl: null,
      },
    ]);
  });

  it('returns freshness metadata for manual syncs', async () => {
    const { controller, calendarSyncService } = buildController();

    calendarSyncService.syncUserCalendar.mockResolvedValue({
      synced: 3,
      created: 1,
      updated: 1,
      deleted: 1,
      errors: [],
      freshness: {
        lastSyncAt: '2026-04-19T10:05:00.000Z',
        lastWebhookAt: '2026-04-19T10:04:30.000Z',
        watchExpiresAt: '2026-04-26T10:00:00.000Z',
        watchStatus: 'active',
        ensuredFreshAt: null,
      },
    });

    const result = await controller.syncCalendar(requestUser);

    expect(result.success).toBe(true);
    expect(result.freshness?.lastSyncAt).toBe('2026-04-19T10:05:00.000Z');
  });

  it('forwards Google webhook headers to the sync service', async () => {
    const { controller, calendarSyncService } = buildController();

    calendarSyncService.handleGoogleWebhookNotification.mockResolvedValue({
      accepted: true,
      queued: true,
      userId: 'user-1',
    });

    const result = await controller.handleGoogleWebhook(
      'channel-1',
      'resource-1',
      'https://resource.example',
      'token-1',
      'exists',
      '7',
    );

    expect(calendarSyncService.handleGoogleWebhookNotification).toHaveBeenCalledWith({
      channelId: 'channel-1',
      resourceId: 'resource-1',
      resourceUri: 'https://resource.example',
      channelToken: 'token-1',
      resourceState: 'exists',
      messageNumber: '7',
    });
    expect(result).toEqual({ success: true, queued: true });
  });

  it('registers a watch after validating the internal service key', async () => {
    const { controller, calendarSyncService } = buildController();

    await controller.registerWatch('test-internal-key', {
      userId: 'user-1',
      organizationId: 'org-1',
    });

    expect(calendarSyncService.activateCalendarConnection).toHaveBeenCalledWith(
      'user-1',
      'org-1',
      'google',
    );
  });

  it('rejects register-watch requests with the wrong internal key', async () => {
    const { controller } = buildController();

    await expect(
      controller.registerWatch('wrong-key', {
        userId: 'user-1',
        organizationId: 'org-1',
      }),
    ).rejects.toBeInstanceOf(HttpException);
  });
});
