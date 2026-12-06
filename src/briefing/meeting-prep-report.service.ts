import { Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureSessions,
  meetingPrepReports,
  meetings,
  type MeetingPrepAnswerSource,
  type MeetingPrepDeliveryChannel,
  type MeetingPrepReportRecord,
  type MeetingPrepSource,
  type MeetingPrepSubject,
  type MeetingPrepMode,
} from '../database';

export interface MeetingPrepReportView {
  id: string;
  calendarEventId: string;
  meetingId: string | null;
  mode: MeetingPrepMode;
  imessage: string;
  note: string;
  subjects: MeetingPrepSubject[];
  answer: string | null;
  answeredAt: string | null;
  answerSource: MeetingPrepAnswerSource | null;
  deliveredAt: string | null;
  deliveredVia: MeetingPrepDeliveryChannel | null;
  sources: MeetingPrepSource[] | null;
  createdAt: string;
}

export interface SaveMeetingPrepReportInput {
  organizationId: string;
  userId: string;
  calendarEventId: string;
  mode: MeetingPrepMode;
  imessage: string;
  note: string;
  subjects: MeetingPrepSubject[];
  sources: MeetingPrepSource[];
}

interface OwnerScope {
  organizationId: string;
  userId: string;
}

@Injectable()
export class MeetingPrepReportService {
  constructor(private readonly drizzle: DrizzleService) {}

  /**
   * Upserts the report for the event. Regenerating replaces the question, so the
   * old answer and delivery state are cleared: an answer to the previous
   * question must never be stored or shown against the new one.
   */
  async save(input: SaveMeetingPrepReportInput): Promise<MeetingPrepReportView> {
    const meetingId = await this.findMeetingId(input.organizationId, input.calendarEventId);

    const [row] = await this.drizzle.db
      .insert(meetingPrepReports)
      .values({
        organizationId: input.organizationId,
        userId: input.userId,
        calendarEventId: input.calendarEventId,
        meetingId,
        mode: input.mode,
        imessage: input.imessage,
        note: input.note,
        subjects: input.subjects,
        sources: storedSources(input.sources),
      })
      .onConflictDoUpdate({
        target: meetingPrepReports.calendarEventId,
        set: {
          meetingId,
          mode: input.mode,
          imessage: input.imessage,
          note: input.note,
          subjects: input.subjects,
          sources: storedSources(input.sources),
          answer: null,
          answeredAt: null,
          answerSource: null,
          deliveredAt: null,
          deliveredVia: null,
          createdAt: new Date(),
        },
      })
      .returning();

    return toView(row);
  }

  async saveAnswer(
    scope: OwnerScope & {
      calendarEventId: string;
      answer: string;
      source: MeetingPrepAnswerSource;
    },
  ): Promise<MeetingPrepReportView | null> {
    const [row] = await this.drizzle.db
      .update(meetingPrepReports)
      .set({ answer: scope.answer, answeredAt: new Date(), answerSource: scope.source })
      .where(
        and(
          eq(meetingPrepReports.calendarEventId, scope.calendarEventId),
          eq(meetingPrepReports.organizationId, scope.organizationId),
          eq(meetingPrepReports.userId, scope.userId),
        ),
      )
      .returning();

    return row ? toView(row) : null;
  }

  async findByCalendarEvent(
    scope: OwnerScope & { calendarEventId: string },
  ): Promise<MeetingPrepReportView | null> {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingPrepReports)
      .where(
        and(
          eq(meetingPrepReports.calendarEventId, scope.calendarEventId),
          eq(meetingPrepReports.organizationId, scope.organizationId),
          eq(meetingPrepReports.userId, scope.userId),
        ),
      )
      .limit(1);

    return row ? toView(row) : null;
  }

  async findByMeeting(
    scope: OwnerScope & { meetingId: string },
  ): Promise<MeetingPrepReportView | null> {
    const [direct] = await this.drizzle.db
      .select()
      .from(meetingPrepReports)
      .where(
        and(
          eq(meetingPrepReports.meetingId, scope.meetingId),
          eq(meetingPrepReports.organizationId, scope.organizationId),
          eq(meetingPrepReports.userId, scope.userId),
        ),
      )
      .orderBy(desc(meetingPrepReports.createdAt))
      .limit(1);
    if (direct) return toView(direct);

    const calendarEventIds = await this.calendarEventIdsForMeeting(
      scope.organizationId,
      scope.meetingId,
    );
    if (calendarEventIds.length === 0) return null;

    const rows = await this.drizzle.db
      .select()
      .from(meetingPrepReports)
      .where(
        and(
          inArray(meetingPrepReports.calendarEventId, calendarEventIds),
          eq(meetingPrepReports.organizationId, scope.organizationId),
          eq(meetingPrepReports.userId, scope.userId),
        ),
      );

    for (const calendarEventId of calendarEventIds) {
      const row = rows.find((candidate) => candidate.calendarEventId === calendarEventId);
      if (row) return toView(row);
    }
    return null;
  }

  /**
   * The prep row is written before the meeting exists. Later reads resolve the
   * calendar event from the meeting's external id and capture sessions.
   */
  private async calendarEventIdsForMeeting(
    organizationId: string,
    meetingId: string,
  ): Promise<string[]> {
    const ids: string[] = [];
    const [meeting] = await this.drizzle.db
      .select({ externalId: meetings.externalId })
      .from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.organizationId, organizationId)))
      .limit(1);
    if (meeting?.externalId) ids.push(meeting.externalId);

    const captures = await this.drizzle.db
      .select({ calendarEventId: meetingCaptureSessions.calendarEventId })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.organizationId, organizationId),
          eq(meetingCaptureSessions.meetingId, meetingId),
          isNotNull(meetingCaptureSessions.calendarEventId),
        ),
      )
      .limit(5);

    for (const capture of captures) {
      if (capture.calendarEventId && !ids.includes(capture.calendarEventId)) {
        ids.push(capture.calendarEventId);
      }
    }
    return ids;
  }

  private async findMeetingId(
    organizationId: string,
    calendarEventId: string,
  ): Promise<string | null> {
    const [byExternalId] = await this.drizzle.db
      .select({ id: meetings.id })
      .from(meetings)
      .where(
        and(eq(meetings.organizationId, organizationId), eq(meetings.externalId, calendarEventId)),
      )
      .limit(1);
    if (byExternalId) return byExternalId.id;

    const [byCapture] = await this.drizzle.db
      .select({ meetingId: meetingCaptureSessions.meetingId })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.organizationId, organizationId),
          eq(meetingCaptureSessions.calendarEventId, calendarEventId),
          isNotNull(meetingCaptureSessions.meetingId),
        ),
      )
      .limit(1);

    return byCapture?.meetingId ?? null;
  }
}

function toView(row: MeetingPrepReportRecord): MeetingPrepReportView {
  return {
    id: row.id,
    calendarEventId: row.calendarEventId,
    meetingId: row.meetingId,
    mode: row.mode,
    imessage: row.imessage,
    note: row.note,
    subjects: row.subjects,
    answer: row.answer,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    answerSource: row.answerSource,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    deliveredVia: row.deliveredVia,
    sources: row.sources ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function storedSources(sources: MeetingPrepSource[]): MeetingPrepSource[] | null {
  return sources.length > 0 ? sources : null;
}
