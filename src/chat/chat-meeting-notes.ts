import { z } from 'zod';
import type { RequestUser } from '../common';
import { Permission } from '../common/guards/permissions.guard';
import { MEETING_USER_NOTE_MAX_BYTES } from '../meetings/meetings.types';
import type { MeetingSource } from '../database';
import type { ChatService } from './chat.service';
import type { UserContext } from './chat.types';

/**
 * addMeetingNote: appends text to the user's own private notes on a meeting or
 * calendar event (the notes the desktop shows on the meeting page). It only
 * touches notes nobody else reads, so it runs without prepare + confirm,
 * behind a per-user rate limit (tool-ratelimit.ts).
 */
export const ADD_MEETING_NOTE_TOOL_NAME = 'addMeetingNote';

export const ADD_MEETING_NOTE_TEXT_MAX = 20_000;

export const ADD_MEETING_NOTE_DESCRIPTION =
  "Add text to the user's own private notes on a meeting or calendar event (the notes on its meeting page in Collabute). " +
  'Use it when the user asks to add, save, write or jot something in the notes of a meeting or an event. ' +
  'Find the event first with getUpcomingCalendarEvents or getCalendarEventsForDate (pass its id as calendarEventId), or the recorded meeting with searchMeetings or getRecentMeetings (pass its id as meetingId). Pass exactly one of the two. ' +
  'The text is added after what is already there; nothing is replaced. Afterwards, tell the user what was added and to which meeting.';

export const addMeetingNoteInputSchema = z.object({
  text: z
    .string()
    .describe(
      `What to add to the notes, in the user's words or as they asked it to be written. 1 to ${ADD_MEETING_NOTE_TEXT_MAX} characters.`,
    ),
  meetingId: z
    .string()
    .optional()
    .describe(
      'Collabute meeting id from searchMeetings or getRecentMeetings. Omit when passing calendarEventId.',
    ),
  calendarEventId: z
    .string()
    .optional()
    .describe(
      'Calendar event id from getUpcomingCalendarEvents or getCalendarEventsForDate. Omit when passing meetingId.',
    ),
  title: z
    .string()
    .optional()
    .describe("The event's title. Only a fallback for when the synced calendar event lacks it."),
  startTime: z
    .string()
    .optional()
    .describe(
      "The event's ISO start time. Only a fallback for when the synced calendar event lacks it.",
    ),
  endTime: z
    .string()
    .optional()
    .describe(
      "The event's ISO end time. Only a fallback for when the synced calendar event lacks it.",
    ),
  meetingUrl: z
    .string()
    .optional()
    .describe(
      "The event's video call link. Only a fallback for when the synced calendar event lacks it.",
    ),
});

export type AddMeetingNoteResult =
  | { ok: true; meetingId: string; title: string | null; noteLength: number }
  | { ok: false; error: string };

const ID_MAX = 256;

const optionalText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

const optionalDate = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

const validDate = (value: Date | null | undefined): Date | undefined =>
  value instanceof Date && !Number.isNaN(value.getTime()) ? value : undefined;

const optionalUrl = (value: unknown): string | undefined => {
  const text = optionalText(value, 2048);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
};

/** Same inference the desktop uses when it creates a meeting from an event. */
function inferMeetingSource(meetingUrl: string | undefined): MeetingSource {
  if (!meetingUrl) return 'MANUAL';
  const host = new URL(meetingUrl).hostname.toLowerCase();
  if (host.includes('meet.google.com')) return 'GOOGLE_MEET';
  if (host.includes('zoom.us')) return 'ZOOM';
  return 'MANUAL';
}

export async function executeAddMeetingNote(
  svc: ChatService,
  userContext: UserContext,
  args: unknown,
): Promise<AddMeetingNoteResult> {
  const notes = svc.meetingUserNotes;
  if (!notes) return { ok: false, error: 'Meeting notes are not available right now.' };

  const raw = (args ?? {}) as Record<string, unknown>;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return { ok: false, error: 'text is required.' };
  if (text.length > ADD_MEETING_NOTE_TEXT_MAX) {
    return { ok: false, error: `text must be at most ${ADD_MEETING_NOTE_TEXT_MAX} characters.` };
  }
  const meetingIdArg = optionalText(raw.meetingId, ID_MAX + 1);
  const calendarEventIdArg = optionalText(raw.calendarEventId, ID_MAX + 1);
  if (Boolean(meetingIdArg) === Boolean(calendarEventIdArg)) {
    return { ok: false, error: 'Pass exactly one of meetingId or calendarEventId.' };
  }
  if ((meetingIdArg ?? calendarEventIdArg)!.length > ID_MAX) {
    return { ok: false, error: 'That id is too long to be a meeting or calendar event id.' };
  }

  const viewer = {
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    email: userContext.userEmail,
    role: userContext.role ?? null,
  };

  try {
    let target: { id: string; title: string | null } | null;
    if (meetingIdArg) {
      target = await notes.findAccessibleMeeting(viewer, meetingIdArg);
      if (!target) {
        return { ok: false, error: 'No meeting with that id that this user can open.' };
      }
    } else {
      const event = await notes.findCalendarEventForUser(userContext.userId, calendarEventIdArg!);
      if (!event) {
        return {
          ok: false,
          error:
            "No calendar event with that id on this user's calendar. Look it up again with getUpcomingCalendarEvents or getCalendarEventsForDate.",
        };
      }
      const existingId = await notes.findMeetingIdByExternalId(
        userContext.organizationId,
        event.id,
      );
      if (existingId) {
        target = await notes.findAccessibleMeeting(viewer, existingId);
        if (!target) {
          return { ok: false, error: "This user can't open the meeting page for that event." };
        }
      } else {
        // POST /meetings needs meeting:create. Background and scheduled runs
        // carry no permission list; they act as the user who set them up.
        const permissions = userContext.permissions;
        if (Array.isArray(permissions) && !permissions.includes(Permission.MEETING_CREATE)) {
          return {
            ok: false,
            error: "This user can't create meetings, so the event has no notes page yet.",
          };
        }
        // The synced event is the source of truth; what the model passed only
        // fills fields the event lacks.
        const meetingUrl = optionalUrl(event.meetingUrl) ?? optionalUrl(raw.meetingUrl);
        const user: RequestUser = {
          id: userContext.userId,
          organizationId: userContext.organizationId,
          email: userContext.userEmail,
          role: userContext.role ?? 'member',
          permissions: permissions ?? [],
        };
        // The meeting the desktop creates for an event (POST /meetings with
        // externalId = the calendar event id); create() is idempotent on it.
        const meeting = await svc.meetingsService.create(user, {
          title:
            optionalText(event.title, 200) ?? optionalText(raw.title, 200) ?? 'Untitled Meeting',
          source: inferMeetingSource(meetingUrl),
          externalId: event.id,
          meetingUrl,
          scheduledStart: validDate(event.startTime) ?? optionalDate(raw.startTime),
          scheduledEnd: validDate(event.endTime) ?? optionalDate(raw.endTime),
        });
        target = { id: meeting.id, title: meeting.title ?? null };
      }
    }

    const note = await notes.appendNote(
      userContext.organizationId,
      userContext.userId,
      target.id,
      text,
    );
    if (!note) {
      return {
        ok: false,
        error: `The notes for this meeting are full (at most ${MEETING_USER_NOTE_MAX_BYTES} bytes), so nothing was added. Tell the user, and suggest they shorten the notes or add something shorter.`,
      };
    }
    return { ok: true, meetingId: target.id, title: target.title, noteLength: note.content.length };
  } catch (error) {
    svc.logger.error(
      `addMeetingNote failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { ok: false, error: 'Could not save the note. Please try again.' };
  }
}
