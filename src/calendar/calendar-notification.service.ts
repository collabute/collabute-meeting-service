import { Injectable, Logger } from '@nestjs/common';
import { eq, and, gt, gte, lte, isNull } from 'drizzle-orm';
import { PosthogAnalyticsService } from '../ai';
import { MEETING_ANALYTICS_EVENTS, trackMeetingEvent } from '../analytics/collabute-analytics';
import {
  DrizzleService,
  calendarEvents,
  meetingPrepReports,
  type CalendarEvent,
} from '../database';
import { isCalendarEventsSchemaMismatch } from '../database/pg-error';
import { retryTransientDatabaseRead } from '../database/transient-database-retry';
import { WebSocketService } from '../websocket/websocket.service';
import { GatewayMemoryClient, InboxClient } from '../common';
import { MeetingPrepService } from './meeting-prep.service';
import type { CalendarEventReminderPayload } from '../websocket/websocket.types';
import { attachBookingDetails } from './bookings/booking-details';
import type { CalendarEventBookingDto } from './calendar.types';

@Injectable()
export class CalendarNotificationService {
  private readonly logger = new Logger(CalendarNotificationService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly wsService: WebSocketService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly inboxClient: InboxClient,
    private readonly analytics: PosthogAnalyticsService,
    private readonly meetingPrep: MeetingPrepService,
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

    const now = new Date();

    try {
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
    } catch (error) {
      if (isCalendarEventsSchemaMismatch(error)) {
        this.logger.warn(
          'calendar_events schema is outdated; skipping reminder check until gateway migration is applied.',
        );
        return result;
      }

      throw error;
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
        purpose: 'background',
      });
      if (memory.systemPromptAddendum) {
        contextNotes = memory.systemPromptAddendum;
      }
    }

    const prepReady =
      reminderType === '10min' ? await this.meetingPrep.hasStoredReport(event) : false;

    const reminder: CalendarEventReminderPayload = {
      eventId: event.id,
      title: event.title,
      startTime: event.startTime.toISOString(),
      endTime: event.endTime.toISOString(),
      meetingUrl: event.meetingUrl,
      minutesUntil,
      reminderType,
      attendees: event.attendees ?? [],
      contextNotes,
      prepReady,
    };

    // Send via WebSocket to the user
    this.wsService.emitCalendarEventReminder(event.userId, reminder);

    // Create inbox entry + emit for desktop app (SYSTEM type, sourceType MEETING)
    if (this.inboxClient.isAvailable() && event.organizationId) {
      const notification = await this.inboxClient.createNotification({
        userId: event.userId,
        organizationId: event.organizationId,
        category: 'MEETING_SUMMARY',
        type: 'MEETING_STARTING_SOON',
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
   * Pre-Meeting Briefing dispatch — driven by the scheduled cron runner
   * (src/jobs/cron-runner.job.ts), NOT by the Inngest reminder cron. The cron
   * runs every 5 minutes, so rather than a tight 10–11 min window we
   * scan every upcoming event within a lead window (default 15 min) that hasn't
   * been briefed yet, and rely on `briefingSentAt` to brief each event exactly
   * once. Lead time therefore lands roughly 5–15 minutes before start.
   * Entirely best-effort: a failure on one event logs and continues; the job
   * never throws out of here.
   */
  async dispatchDueBriefings(): Promise<{ sent: number; errors: string[] }> {
    const result = { sent: 0, errors: [] as string[] };
    const now = new Date();
    const leadMinutes = this.briefingLeadWindowMinutes();
    const windowEnd = new Date(now.getTime() + leadMinutes * 60 * 1000);

    let dueEvents: CalendarEvent[];
    try {
      dueEvents = await retryTransientDatabaseRead(
        () =>
          this.drizzle.db
            .select()
            .from(calendarEvents)
            .where(
              and(
                gt(calendarEvents.startTime, now),
                lte(calendarEvents.startTime, windowEnd),
                isNull(calendarEvents.briefingSentAt),
                eq(calendarEvents.isDismissed, false),
              ),
            ),
        {
          onRetry: (_error, nextAttempt, delayMs) =>
            this.logger.warn(
              `Calendar briefing read could not connect to PostgreSQL; retrying attempt ${nextAttempt}/4 in ${delayMs}ms`,
            ),
        },
      );
    } catch (error) {
      if (isCalendarEventsSchemaMismatch(error)) {
        this.logger.warn(
          'calendar_events schema is outdated; skipping briefing dispatch until gateway migration is applied.',
        );
        return result;
      }
      throw error;
    }

    for (const event of dueEvents) {
      try {
        await this.meetingPrep.deliverBriefing(event);
        result.sent++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        this.logger.warn(`Briefing failed for event ${event.id}: ${message}`);
        result.errors.push(`briefing for ${event.id}: ${message}`);
      }
    }

    if (result.sent > 0 || result.errors.length > 0) {
      this.logger.log(
        `Briefing dispatch: ${result.sent} processed, ${result.errors.length} errors`,
      );
    }

    return result;
  }

  private briefingLeadWindowMinutes(): number {
    const parsed = Number.parseInt(process.env.BRIEFING_LEAD_WINDOW_MINUTES ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 15;
  }

  /**
   * Gets upcoming events for a user (for display in UI)
   */
  async getUpcomingEventsForUser(
    userId: string,
    hoursAhead: number = 24,
  ): Promise<
    Array<
      CalendarEvent & {
        prep: { mode: 'question' | 'report' } | null;
        booking?: CalendarEventBookingDto;
      }
    >
  > {
    const now = new Date();
    const cutoff = new Date(now.getTime() + hoursAhead * 60 * 60 * 1000);

    const rows = await this.drizzle.db
      .select({
        event: calendarEvents,
        prepMode: meetingPrepReports.mode,
      })
      .from(calendarEvents)
      .leftJoin(
        meetingPrepReports,
        eq(meetingPrepReports.calendarEventId, calendarEvents.id),
      )
      .where(
        and(
          eq(calendarEvents.userId, userId),
          gte(calendarEvents.endTime, now),
          lte(calendarEvents.startTime, cutoff),
          eq(calendarEvents.isDismissed, false),
        ),
      )
      .orderBy(calendarEvents.startTime);

    return attachBookingDetails(
      this.drizzle.db,
      userId,
      rows.map((row) => ({
        ...row.event,
        prep: row.prepMode ? { mode: row.prepMode } : null,
      })),
    );
  }
}
