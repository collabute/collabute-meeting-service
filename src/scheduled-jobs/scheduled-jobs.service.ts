import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CalendarNotificationService } from '../calendar/calendar-notification.service';
import { CaldavSyncService } from '../calendar/providers/caldav/caldav-sync.service';
import { BookingSyncService } from '../calendar/bookings/booking-sync.service';
import { CronLockService } from './cron-lock.service';

/**
 * In-process schedulers for the high-frequency ticks that used to run as
 * Inngest cron functions. Event-driven and low-frequency work stays on
 * Inngest; these run here because their tick volume alone dominated the
 * Inngest plan quota.
 */
@Injectable()
export class ScheduledJobsService {
  private readonly logger = new Logger(ScheduledJobsService.name);

  constructor(
    private readonly lock: CronLockService,
    private readonly calendarNotification: CalendarNotificationService,
    private readonly caldavSync: CaldavSyncService,
    private readonly bookingSync: BookingSyncService,
  ) {}

  /** Sends calendar reminders at 10 minutes and 1 minute before meeting start. */
  @Cron('* * * * *')
  async calendarReminderCheck(): Promise<void> {
    await this.lock.withLock('calendar-reminder-check', 55, async () => {
      const result = await this.calendarNotification.checkAndSendReminders();
      if (result.sent10min || result.sent1min || result.errors.length) {
        this.logger.log(
          `Calendar reminder check: sent10min=${result.sent10min} sent1min=${result.sent1min} errors=${result.errors.length}`,
        );
      }
    });
  }

  /** Polls CalDAV accounts; CalDAV has no push notifications. */
  @Cron('*/5 * * * *')
  async caldavPoll(): Promise<void> {
    await this.lock.withLock('caldav-poll', 290, async () => {
      const result = await this.caldavSync.syncDueUsers();
      if (result.users || result.errors) {
        this.logger.log(`CalDAV poll: users=${result.users} errors=${result.errors}`);
      }
    });
  }

  /**
   * Polls Calendly / Cal.com connections: every 15 minutes when webhooks are
   * unavailable, daily as a safety net otherwise (driven by nextSyncAt).
   */
  @Cron('*/15 * * * *')
  async bookingPoll(): Promise<void> {
    await this.lock.withLock('booking-poll', 870, async () => {
      const result = await this.bookingSync.pollDueConnections();
      if (result.connections || result.errors) {
        this.logger.log(`Booking poll: connections=${result.connections} errors=${result.errors}`);
      }
    });
  }
}
