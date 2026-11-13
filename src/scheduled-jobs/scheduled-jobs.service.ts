import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { asc, eq } from 'drizzle-orm';
import {
  DrizzleService,
  meetings,
  transcriptions,
  transcriptionSegments,
  meetingDetectedActions,
} from '../database';
import { CalendarNotificationService } from '../calendar/calendar-notification.service';
import { CaldavSyncService } from '../calendar/providers/caldav/caldav-sync.service';
import { BookingSyncService } from '../calendar/bookings/booking-sync.service';
import { ActionDetectorService } from '../action-detection/action-detector.service';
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
    private readonly drizzle: DrizzleService,
    private readonly calendarNotification: CalendarNotificationService,
    private readonly actionDetector: ActionDetectorService,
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

  /**
   * Incremental action detection on all currently-recording (IN_PROGRESS)
   * meetings. For each meeting it resolves the transcription, loads segments,
   * passes already-detected quotes as excludeQuotes (dedup), and calls
   * ActionDetectorService.detectActions with fromLivePass: true. A failure on
   * one meeting is caught, logged, and does NOT abort the others.
   */
  @Cron('*/10 * * * *')
  async liveActionDetection(): Promise<void> {
    await this.lock.withLock('live-action-detection', 590, async () => {
      if (!this.actionDetector.isAvailable()) {
        this.logger.log('ActionDetectorService unavailable; skipping live action detection pass');
        return;
      }

      const recordingMeetings = await this.drizzle.db
        .select({
          id: meetings.id,
          organizationId: meetings.organizationId,
        })
        .from(meetings)
        .where(eq(meetings.status, 'IN_PROGRESS'));

      this.logger.log(
        `Live action detection: found ${recordingMeetings.length} recording meeting(s)`,
      );

      // Serial pass with unbounded LLM calls can outlive the 590s lock TTL,
      // letting the next tick start against a stale excludeQuotes snapshot
      // and re-detect the same actions. Stop with headroom before the lock
      // expires; anything left over is picked up on the next tick.
      const startedAt = Date.now();
      const timeBudgetMs = 8 * 60 * 1000;

      for (const [index, meeting] of recordingMeetings.entries()) {
        if (Date.now() - startedAt > timeBudgetMs) {
          const remaining = recordingMeetings.length - index;
          this.logger.warn(
            `Live action detection: time budget exceeded, skipping ${remaining} remaining meeting(s); they will be picked up next tick`,
          );
          break;
        }

        try {
          const [transcription] = await this.drizzle.db
            .select({ id: transcriptions.id, fullText: transcriptions.fullText })
            .from(transcriptions)
            .where(eq(transcriptions.meetingId, meeting.id));

          if (!transcription || !transcription.fullText?.trim()) {
            this.logger.log(`No transcription yet for meeting ${meeting.id}; skipping`);
            continue;
          }

          const segments = await this.drizzle.db
            .select({
              id: transcriptionSegments.id,
              text: transcriptionSegments.text,
              startTime: transcriptionSegments.startTime,
              endTime: transcriptionSegments.endTime,
              speakerLabel: transcriptionSegments.speakerLabel,
            })
            .from(transcriptionSegments)
            .where(eq(transcriptionSegments.transcriptionId, transcription.id))
            .orderBy(
              asc(transcriptionSegments.sequenceNumber),
              asc(transcriptionSegments.startTime),
            );

          const existingActions = await this.drizzle.db
            .select({ spanQuote: meetingDetectedActions.spanQuote })
            .from(meetingDetectedActions)
            .where(eq(meetingDetectedActions.meetingId, meeting.id));

          const excludeQuotes = existingActions
            .map((a) => a.spanQuote)
            .filter((q): q is string => Boolean(q));

          const actions = await this.actionDetector.detectActions({
            meetingId: meeting.id,
            transcriptionId: transcription.id,
            organizationId: meeting.organizationId,
            fullText: transcription.fullText,
            segments,
            fromLivePass: true,
            excludeQuotes,
          });

          this.logger.log(
            `Live action detection: detected ${actions.length} new action(s) for meeting ${meeting.id}`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`Live action detection failed for meeting ${meeting.id}: ${message}`);
        }
      }
    });
  }
}
