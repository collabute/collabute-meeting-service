import { Injectable, Logger } from '@nestjs/common';
import { eq, and, gt, gte, lte, isNull } from 'drizzle-orm';
import { PosthogAnalyticsService } from '../ai';
import { MEETING_ANALYTICS_EVENTS, trackMeetingEvent } from '../analytics/collabute-analytics';
import { DrizzleService, calendarEvents, users, type CalendarEvent } from '../database';
import { isCalendarEventsSchemaMismatch } from '../database/pg-error';
import { retryTransientDatabaseRead } from '../database/transient-database-retry';
import { WebSocketService } from '../websocket/websocket.service';
import {
  GatewayMemoryClient,
  InboxClient,
  ParticipantContextClient,
  CommunicationServiceClient,
} from '../common';
import { MeetingBriefingService } from '../briefing';
import type { CalendarEventReminderPayload } from '../websocket/websocket.types';

@Injectable()
export class CalendarNotificationService {
  private readonly logger = new Logger(CalendarNotificationService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly wsService: WebSocketService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly inboxClient: InboxClient,
    private readonly analytics: PosthogAnalyticsService,
    private readonly participantContext: ParticipantContextClient,
    private readonly commsClient: CommunicationServiceClient,
    private readonly briefingService: MeetingBriefingService,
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
      attendees: event.attendees ?? [],
      contextNotes,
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
   * Pre-Meeting Briefing dispatch — driven by the Railway cron runner
   * (src/jobs/cron-runner.job.ts), NOT by the Inngest reminder cron. Railway
   * cron runs at a ~5-minute floor, so rather than a tight 10–11 min window we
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
        await this.maybeSendBriefing(event);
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
   * Pre-Meeting Briefing orchestration (10-min path only). Builds the
   * non-self participant list, upserts entities + fetches relationship context
   * from the gateway, generates a briefing, and DMs it via the user's preferred
   * connected direct channel (iMessage, then Slack, then Teams) via the
   * communication-service. Sets `briefingSentAt` on a successful or definitively
   * skipped attempt so cron retries never double-send. Never throws.
   */
  private async maybeSendBriefing(event: CalendarEvent): Promise<void> {
    if (!event.organizationId || event.briefingSentAt) {
      return;
    }

    const ctx = { organizationId: event.organizationId, userId: event.userId };

    // Resolve the organizer's own email so we never brief them about themselves.
    let selfEmail: string | undefined;
    try {
      const [organizer] = await this.drizzle.db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, event.userId))
        .limit(1);
      selfEmail = organizer?.email?.toLowerCase().trim();
    } catch {
      this.logger.debug(`Could not resolve organizer email for user ${event.userId}`);
    }

    const participants = this.buildBriefingParticipants(event, selfEmail);
    if (participants.length === 0) {
      // No other attendees -> nothing useful to brief. Mark handled.
      await this.markBriefingSent(event.id);
      return;
    }

    // 1. Upsert participant entities into the gateway context graph (best-effort).
    await this.participantContext.upsertParticipants({
      organizationId: event.organizationId,
      participants,
      source: 'calendar',
      meetingId: event.id,
    });

    // 2. Fetch relationship context (best-effort; null/thin drives a fallback).
    const emailParticipants = participants
      .filter((p) => Boolean(p.email))
      .map((p) => ({ email: p.email as string, name: p.name }));
    const relationship = await this.participantContext.getRelationshipContext({
      userId: event.userId,
      organizationId: event.organizationId,
      meetingTitle: event.title,
      participants: emailParticipants,
    });

    // 3. Generate the briefing (no tools in Phase 1).
    const briefing = await this.briefingService.generate({
      event,
      relationship,
      attendeeNames: participants.map((p) => p.name ?? p.email ?? '').filter((n) => n.length > 0),
    });

    // 4. Pick a connected platform and deliver.
    const platform = await this.commsClient.pickDeliveryPlatform(ctx);
    if (!platform) {
      this.logger.debug(
        `No connected DM platform for org ${event.organizationId}; skipping briefing DM`,
      );
      await this.markBriefingSent(event.id);
      return;
    }

    const delivery = await this.commsClient.sendDirectMessageToUser(
      ctx,
      {
        userId: event.userId,
        text: briefing.text,
        blocks: briefing.blocks,
        card: briefing.card,
        reason: 'meeting_prep',
      },
      platform,
    );

    this.logger.debug(
      `Briefing DM for event ${event.id} via ${platform}: delivered=${delivery.delivered}` +
        (delivery.reason ? ` (${delivery.reason})` : ''),
    );

    // 5. Mark sent so we send at most one briefing per event per window.
    await this.markBriefingSent(event.id);
  }

  /**
   * Build the de-duped briefing participant list from the event, excluding the
   * organizer (self) by normalized email. Prefers `attendeeProfiles` (name +
   * email); falls back to the `attendees` email array.
   */
  private buildBriefingParticipants(
    event: CalendarEvent,
    selfEmail?: string,
  ): Array<{ email?: string; name?: string }> {
    const seen = new Set<string>();
    const result: Array<{ email?: string; name?: string }> = [];

    const profiles = event.attendeeProfiles ?? [];
    if (profiles.length > 0) {
      for (const profile of profiles) {
        const email = profile.email?.toLowerCase().trim();
        if (email && selfEmail && email === selfEmail) continue;
        if (email && seen.has(email)) continue;
        if (email) seen.add(email);
        result.push({
          email: email || undefined,
          name: profile.displayName ?? undefined,
        });
      }
      return result;
    }

    for (const raw of event.attendees ?? []) {
      const email = raw?.toLowerCase().trim();
      if (!email) continue;
      if (selfEmail && email === selfEmail) continue;
      if (seen.has(email)) continue;
      seen.add(email);
      result.push({ email });
    }

    return result;
  }

  private async markBriefingSent(eventId: string): Promise<void> {
    await this.drizzle.db
      .update(calendarEvents)
      .set({ briefingSentAt: new Date() })
      .where(eq(calendarEvents.id, eventId));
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
          gte(calendarEvents.endTime, now),
          lte(calendarEvents.startTime, cutoff),
          eq(calendarEvents.isDismissed, false),
        ),
      )
      .orderBy(calendarEvents.startTime);
  }
}
