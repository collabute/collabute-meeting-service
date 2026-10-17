import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  DrizzleService,
  aiBehaviorPreferences,
  calendarEvents,
  users,
  type CalendarEvent,
} from '../database';
import { CommunicationServiceClient, ParticipantContextClient } from '../common';
import {
  MeetingBriefingService,
  MeetingPrepFactsService,
  MeetingPrepReportService,
  type MeetingPrepReportView,
} from '../briefing';
import { collectPrepSources } from '../briefing/meeting-prep-facts';
import { WebSocketService } from '../websocket/websocket.service';
import { bookingPromptContext, loadBookingsForEvents } from './bookings/booking-details';

const REGENERATE_COOLDOWN_MS = 60_000;
/** Leaves headroom under the gateway's 30s route timeout for "Prepare now". */
const PREPARE_NOW_BUDGET_MS = 25_000;
const MAX_ANSWER_LENGTH = 2_000;

interface OwnerScope {
  organizationId: string;
  userId: string;
}

export type ClaimChatAnswerResult =
  | { claimed: false }
  | { claimed: true; meetingTitle: string };

/**
 * Owns the pre-meeting prep lifecycle: generating and storing the report,
 * delivering the short DM once, on-demand "Prepare now", and answers to the
 * prep question from desktop or chat.
 */
@Injectable()
export class MeetingPrepService {
  private readonly logger = new Logger(MeetingPrepService.name);
  private readonly preparing = new Set<string>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly wsService: WebSocketService,
    private readonly participantContext: ParticipantContextClient,
    private readonly commsClient: CommunicationServiceClient,
    private readonly briefingService: MeetingBriefingService,
    private readonly prepFacts: MeetingPrepFactsService,
    private readonly prepReports: MeetingPrepReportService,
  ) {}

  /**
   * Cron path. Reuses a report the user already prepared, otherwise generates
   * one, then DMs the short text. `briefingSentAt` is set only once a report
   * exists, so a model failure leaves the event eligible for the next run.
   */
  async deliverBriefing(event: CalendarEvent): Promise<void> {
    if (!event.organizationId || event.briefingSentAt) {
      return;
    }
    if (!(await this.isPrepEnabled(event.userId))) {
      return;
    }

    const scope = { organizationId: event.organizationId, userId: event.userId };
    const report =
      (await this.prepReports.findByCalendarEvent({ ...scope, calendarEventId: event.id })) ??
      (await this.generateAndStore(event, event.organizationId));
    if (!report) {
      this.logger.warn(`Prep generation produced nothing for event=${event.id}`);
      return;
    }

    if (report.mode === 'question' && report.answer) {
      // Answered on desktop after "Prepare now": asking again would be noise,
      // and a reply could be claimed by another meeting's open question.
      this.logger.debug(`Prep question for event ${event.id} already answered; skipping DM`);
      await this.markBriefingSent(event.id);
      return;
    }

    const platform = await this.commsClient.pickDeliveryPlatform(scope);
    if (!platform) {
      this.logger.debug(
        `No connected DM platform for org ${event.organizationId}; prep note saved without a DM`,
      );
    } else {
      const delivery = await this.commsClient.sendDirectMessageToUser(
        scope,
        { userId: event.userId, text: report.imessage, reason: 'meeting_prep' },
        platform,
      );
      this.logger.debug(
        `Prep DM for event ${event.id} via ${platform}: delivered=${delivery.delivered}` +
          (delivery.reason ? ` (${delivery.reason})` : ''),
      );
      if (delivery.delivered) {
        await this.prepReports.markDelivered(report.id, platform);
      }
    }

    await this.markBriefingSent(event.id);
  }

  /** "Prepare now" from desktop. Never sends a DM; the cron delivers it on time. */
  async prepareNow(
    scope: OwnerScope & { calendarEventId: string; regenerate: boolean },
  ): Promise<MeetingPrepReportView> {
    const deadline = Date.now() + PREPARE_NOW_BUDGET_MS;
    if (!(await this.isPrepEnabled(scope.userId))) {
      throw new ForbiddenException('Meeting prep is turned off in AI Behavior.');
    }

    const event = await this.findOwnedEvent(scope);
    if (!event) {
      throw new NotFoundException('Calendar event not found');
    }
    if (event.endTime.getTime() <= Date.now()) {
      throw new BadRequestException('This meeting has already ended.');
    }

    const existing = await this.prepReports.findByCalendarEvent(scope);
    if (existing && !scope.regenerate) {
      return existing;
    }
    if (existing && Date.now() - Date.parse(existing.createdAt) < REGENERATE_COOLDOWN_MS) {
      throw new HttpException(
        'Prep was just updated. Try again in a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // The cooldown check above is not atomic; this stops a double click from
    // running the model twice on this instance.
    if (this.preparing.has(event.id)) {
      throw new HttpException('Prep is already being prepared.', HttpStatus.CONFLICT);
    }
    this.preparing.add(event.id);
    let report: MeetingPrepReportView | null;
    try {
      report = await this.generateAndStore(event, scope.organizationId, deadline);
    } finally {
      this.preparing.delete(event.id);
    }
    if (!report) {
      throw new HttpException(
        "Couldn't prepare this meeting. Try again.",
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return report;
  }

  async answerFromDesktop(
    scope: OwnerScope & { calendarEventId: string; answer: string },
  ): Promise<MeetingPrepReportView> {
    const report = await this.prepReports.saveAnswer({
      ...scope,
      answer: scope.answer.slice(0, MAX_ANSWER_LENGTH),
      source: 'desktop',
    });
    if (!report) {
      throw new NotFoundException('Prep report not found');
    }
    this.emitReady(scope.userId, report);
    return report;
  }

  async claimChatAnswer(
    scope: OwnerScope & {
      text: string;
      receivedAt: Date;
      previousInboundAt?: Date;
      channel: 'imessage';
    },
  ): Promise<ClaimChatAnswerResult> {
    const claimed = await this.prepReports.claimAnswer({
      ...scope,
      text: scope.text.slice(0, MAX_ANSWER_LENGTH),
    });
    if (!claimed) {
      return { claimed: false };
    }
    this.emitReady(claimed.userId, claimed.report);
    return { claimed: true, meetingTitle: claimed.meetingTitle };
  }

  /** Best-effort: a lookup failure must never block the meeting reminder. */
  async hasStoredReport(event: CalendarEvent): Promise<boolean> {
    if (!event.organizationId) return false;
    try {
      const report = await this.prepReports.findByCalendarEvent({
        organizationId: event.organizationId,
        userId: event.userId,
        calendarEventId: event.id,
      });
      return report !== null;
    } catch (error) {
      this.logger.warn(`Prep report lookup failed for event=${event.id}`, error);
      return false;
    }
  }

  /**
   * Prep stays on unless the user picked focuses and left this one out.
   * A missing row, or an empty list, is the default: prep on.
   */
  private async isPrepEnabled(userId: string): Promise<boolean> {
    const [row] = await this.drizzle.db
      .select({ focusDomains: aiBehaviorPreferences.focusDomains })
      .from(aiBehaviorPreferences)
      .where(eq(aiBehaviorPreferences.userId, userId))
      .limit(1);
    const domains = row?.focusDomains;
    if (!domains || domains.length === 0) return true;
    return domains.includes('pre-meeting-briefing');
  }

  private async generateAndStore(
    event: CalendarEvent,
    organizationId: string,
    deadline?: number,
  ): Promise<MeetingPrepReportView | null> {
    const participants = this.buildParticipants(event, await this.findOwnerEmail(event.userId));

    if (participants.length > 0) {
      await this.participantContext.upsertParticipants({
        organizationId,
        participants,
        source: 'calendar',
        meetingId: event.id,
      });
    }

    const relationship = await this.participantContext.getRelationshipContext({
      userId: event.userId,
      organizationId,
      meetingTitle: event.title,
      participants: participants.flatMap((participant) =>
        participant.email ? [{ email: participant.email, name: participant.name }] : [],
      ),
    });

    const booking = await this.loadBookingContext(event);
    const facts = await this.prepFacts.build({ event, participants, relationship, booking });
    const draft = await this.briefingService.generate({ event, facts, deadline });
    if (!draft) {
      return null;
    }

    const report = await this.prepReports.save({
      organizationId,
      userId: event.userId,
      calendarEventId: event.id,
      mode: draft.mode,
      imessage: draft.imessage,
      note: draft.note,
      subjects: draft.subjects,
      sources: collectPrepSources(facts),
    });
    this.emitReady(event.userId, report);
    return report;
  }

  /** Booking event type and form answers, when the meeting was booked via Calendly / Cal.com. */
  private async loadBookingContext(event: CalendarEvent) {
    try {
      const bookings = await loadBookingsForEvents(this.drizzle.db, event.userId, [event]);
      return bookingPromptContext(bookings.get(event.id));
    } catch (error) {
      this.logger.warn(
        `Booking context unavailable for event=${event.id}: ${error instanceof Error ? error.name : 'unknown'}`,
      );
      return null;
    }
  }

  private emitReady(userId: string, report: MeetingPrepReportView): void {
    this.wsService.emitMeetingPrepReady(userId, {
      calendarEventId: report.calendarEventId,
      meetingId: report.meetingId,
    });
  }

  private async findOwnedEvent(
    scope: OwnerScope & { calendarEventId: string },
  ): Promise<CalendarEvent | null> {
    const [event] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.id, scope.calendarEventId),
          eq(calendarEvents.organizationId, scope.organizationId),
          eq(calendarEvents.userId, scope.userId),
        ),
      )
      .limit(1);
    return event ?? null;
  }

  private async findOwnerEmail(userId: string): Promise<string | undefined> {
    try {
      const [owner] = await this.drizzle.db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return owner?.email?.toLowerCase().trim();
    } catch {
      this.logger.debug(`Could not resolve organizer email for user ${userId}`);
      return undefined;
    }
  }

  /**
   * De-duped attendee list without the owner, by normalized email. Prefers
   * `attendeeProfiles` (name + email); falls back to the `attendees` emails.
   */
  private buildParticipants(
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
}
