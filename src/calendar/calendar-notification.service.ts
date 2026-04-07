import { Injectable, Logger } from '@nestjs/common';
import { eq, and, gte, lte, isNull } from 'drizzle-orm';
import { PosthogAnalyticsService } from '../ai';
import { CALENDAR_FRESHNESS } from './calendar.constants';
import {
  MEETING_ANALYTICS_EVENTS,
  trackMeetingEvent,
} from '../analytics/collabute-analytics';
import { DrizzleService, calendarEvents, type CalendarEvent } from '../database';
import { WebSocketService } from '../websocket/websocket.service';
import { GatewayMemoryClient, InboxClient } from '../common';
import type { CalendarEventReminderPayload } from '../websocket/websocket.types';
import { CalendarSyncService } from './calendar-sync.service';

@Injectable()
export class CalendarNotificationService {
  private readonly logger = new Logger(CalendarNotificationService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly wsService: WebSocketService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly inboxClient: InboxClient,
    private readonly analytics: PosthogAnalyticsService,
    private readonly calendarSync: CalendarSyncService,
  ) {}

  /**
   * Checks for upcoming events and sends reminders
   * Called by Inngest cron job every minute
   */
  async checkAndSendReminders(): Promise<{
    sent10min: number;
    sent1min: number;
    errors: string[];
  }> {
    const result = {
      sent10min: 0,
      sent1min: 0,
      errors: [] as string[],
    };

    const trackedUsers = await this.calendarSync.getTrackedUsers();
    for (const user of trackedUsers) {
      try {
        await this.calendarSync.ensureFreshCalendar(user.userId, user.organizationId ?? undefined, {
          maxStalenessMs: CALENDAR_FRESHNESS.reminderMaxStalenessMs,
          reason: 'calendar-reminder-check',
          renewWatch: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        result.errors.push(`freshness check for ${user.userId}: ${message}`);
      }
    }

    const now = new Date();

    // Check for 10-minute reminders
    const tenMinFromNow = new Date(now.getTime() + 10 * 60 * 1000);
    const elevenMinFromNow = new Date(now.getTime() + 11 * 60 * 1000);

    const events10min = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          gte(calendarEvents.startTime, tenMinFromNow),
          lte(calendarEvents.startTime, elevenMinFromNow),
          isNull(calendarEvents.reminder10minSentAt),
          eq(calendarEvents.isDismissed, false),
        ),
      );

    for (const event of events10min) {
      try {
        await this.sendReminder(event, '10min');
        result.sent10min++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        result.errors.push(`10min reminder for ${event.id}: ${message}`);
      }
    }

    // Check for 1-minute reminders
    const oneMinFromNow = new Date(now.getTime() + 1 * 60 * 1000);
    const twoMinFromNow = new Date(now.getTime() + 2 * 60 * 1000);

    const events1min = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          gte(calendarEvents.startTime, oneMinFromNow),
          lte(calendarEvents.startTime, twoMinFromNow),
          isNull(calendarEvents.reminder1minSentAt),
          eq(calendarEvents.isDismissed, false),
        ),
      );

    for (const event of events1min) {
      try {
        await this.sendReminder(event, '1min');
        result.sent1min++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        result.errors.push(`1min reminder for ${event.id}: ${message}`);
      }
    }

    if (result.sent10min > 0 || result.sent1min > 0) {
      this.logger.log(`Sent reminders: ${result.sent10min} (10min), ${result.sent1min} (1min)`);
    }

    return result;
  }

  /**
   * Sends a reminder for a calendar event
   */
  private async sendReminder(event: CalendarEvent, reminderType: '10min' | '1min'): Promise<void> {
    const now = new Date();
    const minutesUntil = Math.round((event.startTime.getTime() - now.getTime()) / (60 * 1000));

    // Fetch memory context for 10-minute reminders (prep notes)
    let contextNotes: string | undefined;
    if (reminderType === '10min' && event.organizationId) {
      const memory = await this.gatewayMemory.getMemory({
        userId: event.userId,
        organizationId: event.organizationId,
        intentType: 'calendar_reminder',
      });
      if (memory.systemPromptAddendum) {
        contextNotes = memory.systemPromptAddendum;
      }
    }

    const reminder: CalendarEventReminderPayload = {
      eventId: event.id,
      title: event.title,
      startTime: event.startTime.toISOString(),
      endTime: event.endTime.toISOString(),
      meetingUrl: event.meetingUrl,
      minutesUntil,
      reminderType,
      contextNotes,
    };

    // Send via WebSocket to the user
    this.wsService.emitCalendarEventReminder(event.userId, reminder);

    // Create inbox entry + emit for desktop app (SYSTEM type, sourceType MEETING)
    if (this.inboxClient.isAvailable() && event.organizationId) {
      const notification = await this.inboxClient.createNotification({
        userId: event.userId,
        organizationId: event.organizationId,
        type: 'MEETING_COMPLETED', // Reused; sourceType MEETING, metadata has reminderType
        title: `${reminderType === '10min' ? '10 min' : '1 min'} until: ${event.title}`,
        description: `Starts at ${event.startTime.toLocaleTimeString()}`,
        sourceType: 'MEETING',
        sourceId: event.id,
        metadata: { reminderType, eventId: event.id },
      });
      if (notification) {
        this.wsService.emitInboxNotification(event.userId, notification);
      }
    }

    // Mark reminder as sent
    const updateField = reminderType === '10min' ? 'reminder10minSentAt' : 'reminder1minSentAt';

    await this.drizzle.db
      .update(calendarEvents)
      .set({ [updateField]: now })
      .where(eq(calendarEvents.id, event.id));

    trackMeetingEvent(this.analytics, {
      event: MEETING_ANALYTICS_EVENTS.NOTIFICATION_MEETING_STARTING,
      distinctId: event.userId,
      organizationId: event.organizationId,
      traceId: `calendar_reminder_${event.id}_${reminderType}`,
      properties: {
        eventId: event.id,
        reminderType,
        minutesUntil,
      },
    });

    this.logger.debug(
      `Sent ${reminderType} reminder for event "${event.title}" to user ${event.userId}`,
    );
  }

  /**
   * Gets upcoming events for a user (for display in UI)
   */
  async getUpcomingEventsForUser(
    userId: string,
    hoursAhead: number = 24,
  ): Promise<CalendarEvent[]> {
    const now = new Date();
    const cutoff = new Date(now.getTime() + hoursAhead * 60 * 60 * 1000);

    return this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          gte(calendarEvents.startTime, now),
          lte(calendarEvents.startTime, cutoff),
          eq(calendarEvents.isDismissed, false),
        ),
      )
      .orderBy(calendarEvents.startTime);
  }
}
