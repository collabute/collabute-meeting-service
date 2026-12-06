import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DrizzleService, calendarEvents, meetingUserNotes, meetings } from '../../database';
import { MeetingAccessService, type MeetingViewerContext } from './meeting-access.service';

export interface MeetingUserNoteResponse {
  content: string;
  updatedAt: string;
}

/**
 * updatedAt of a note the user never saved. The desktop merges its local copy
 * by last writer wins on updatedAt, so a missing note must look older than any
 * local edit. It is 1 ms after the epoch, not the epoch itself: the desktop
 * reads a timestamp of 0 or less as missing and replaces it with "now", which
 * would let the empty server note overwrite the local one.
 */
export const EMPTY_NOTE_UPDATED_AT = new Date(1).toISOString();

export interface MeetingNoteTarget {
  id: string;
  title: string | null;
}

/**
 * A user's private notes on a meeting (one row per meeting and user). Callers
 * check that the user can access the meeting first; the note methods only
 * scope rows by organization, meeting and user.
 */
@Injectable()
export class MeetingUserNotesService {
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly accessService: MeetingAccessService,
  ) {}

  async getNote(
    organizationId: string,
    userId: string,
    meetingId: string,
  ): Promise<MeetingUserNoteResponse> {
    const [row] = await this.drizzle.db
      .select({ content: meetingUserNotes.content, updatedAt: meetingUserNotes.updatedAt })
      .from(meetingUserNotes)
      .where(
        and(
          eq(meetingUserNotes.organizationId, organizationId),
          eq(meetingUserNotes.meetingId, meetingId),
          eq(meetingUserNotes.userId, userId),
        ),
      )
      .limit(1);
    if (!row) return { content: '', updatedAt: EMPTY_NOTE_UPDATED_AT };
    return toResponse(row);
  }

  /** Replaces the note's content. updated_at is the server's clock. */
  async saveNote(
    organizationId: string,
    userId: string,
    meetingId: string,
    content: string,
  ): Promise<MeetingUserNoteResponse> {
    const [row] = await this.drizzle.db
      .insert(meetingUserNotes)
      .values({ organizationId, meetingId, userId, content })
      .onConflictDoUpdate({
        target: [meetingUserNotes.meetingId, meetingUserNotes.userId],
        set: { content, updatedAt: sql`now()` },
      })
      .returning({ content: meetingUserNotes.content, updatedAt: meetingUserNotes.updatedAt });
    return toResponse(row);
  }

  /**
   * Adds text to the end of the note, after a blank line, in one statement so
   * concurrent appends and saves never lose each other's text.
   */
  async appendNote(
    organizationId: string,
    userId: string,
    meetingId: string,
    text: string,
  ): Promise<MeetingUserNoteResponse> {
    const [row] = await this.drizzle.db
      .insert(meetingUserNotes)
      .values({ organizationId, meetingId, userId, content: text })
      .onConflictDoUpdate({
        target: [meetingUserNotes.meetingId, meetingUserNotes.userId],
        set: {
          content: sql`CASE WHEN "meeting_user_notes"."content" = '' THEN excluded."content" ELSE "meeting_user_notes"."content" || E'\\n\\n' || excluded."content" END`,
          updatedAt: sql`now()`,
        },
      })
      .returning({ content: meetingUserNotes.content, updatedAt: meetingUserNotes.updatedAt });
    return toResponse(row);
  }

  /** The meeting, if it is in the viewer's organization and they can open it. */
  async findAccessibleMeeting(
    viewer: MeetingViewerContext,
    meetingId: string,
  ): Promise<MeetingNoteTarget | null> {
    const access = await this.accessService.getViewerAccessForMeeting(meetingId, viewer);
    if (!access) return null;
    const [meeting] = await this.drizzle.db
      .select({ id: meetings.id, title: meetings.title })
      .from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.organizationId, viewer.organizationId)))
      .limit(1);
    return meeting ?? null;
  }

  /** The id of the organization's meeting made from this calendar event, or null. */
  async findMeetingIdByExternalId(
    organizationId: string,
    externalId: string,
  ): Promise<string | null> {
    const [meeting] = await this.drizzle.db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(eq(meetings.organizationId, organizationId), eq(meetings.externalId, externalId)))
      .limit(1);
    return meeting?.id ?? null;
  }

  /** The user's own synced calendar event with this id, or null. */
  async findCalendarEventForUser(userId: string, calendarEventId: string) {
    const [event] = await this.drizzle.db
      .select({
        id: calendarEvents.id,
        title: calendarEvents.title,
        startTime: calendarEvents.startTime,
        endTime: calendarEvents.endTime,
        meetingUrl: calendarEvents.meetingUrl,
      })
      .from(calendarEvents)
      .where(and(eq(calendarEvents.id, calendarEventId), eq(calendarEvents.userId, userId)))
      .limit(1);
    return event ?? null;
  }
}

function toResponse(row: { content: string; updatedAt: Date }): MeetingUserNoteResponse {
  return { content: row.content, updatedAt: row.updatedAt.toISOString() };
}
