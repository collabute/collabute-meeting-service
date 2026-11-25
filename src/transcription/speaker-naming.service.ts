import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output } from 'ai';
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { VercelAiService } from '../ai';
import { FAST_CLASSIFY_MODEL } from '../common/constants';
import { calendarEvents, DrizzleService, meetingParticipants, meetings, users } from '../database';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import {
  acceptSpeakerNames,
  allRemoteLabels,
  buildNamingTranscript,
  dominantRemoteLabel,
  meetingUrlKey,
  uniqueNames,
  unnamedRemoteLabels,
} from './speaker-naming.util';

const NAMING_TRANSCRIPT_MAX_CHARS = 24_000;
const NAMING_TIMEOUT_MS = 20_000;
const CALENDAR_MATCH_SLACK_MS = 15 * 60 * 1000;
const MIN_CALENDAR_OVERLAP_MS = 5 * 60 * 1000;
const NON_PERSON_EMAIL =
  /@(?:resource|group|group\.v)\.calendar\.google\.com$|^(?:room|rooms|conf)[-_.]/iu;

const SPEAKER_NAMING_PROMPT = `You name the speakers in a meeting transcript.

Lines start with a speaker label. "me" is the person who recorded the meeting; their name is given when known. Labels like "them-0" and "them-1" are other voices separated by diarization, so one person can appear under more than one label.

For each label you are asked about, give the person's name only when the transcript shows who it is: they introduce themselves, or someone greets, introduces, or addresses them by name and that label is the one who answers. A name mentioned in passing ("I talked to Kenny") is not evidence. Use a listed participant's full name when one matches. Otherwise name is null.

evidence is the text of one transcript line, copied exactly, that contains the name and shows it. Otherwise null. confidence is 0 to 1. Do not guess from voice, topic, or job role.`;

const SpeakerNamesSchema = z.object({
  speakers: z
    .array(
      z.object({
        label: z.string(),
        name: z.string().nullable(),
        evidence: z.string().nullable(),
        confidence: z.number().min(0).max(1),
      }),
    )
    .max(20),
});

interface NamingContext {
  mode: 'STANDARD' | 'MEETING_ROOM';
  ownerName: string | null;
  /** Names offered to the model, which must quote transcript evidence. */
  remoteCandidates: string[];
  /**
   * The one name that may label the dominant voice without evidence, when
   * exactly one remote person is known to be on this call; empty otherwise.
   */
  shortcutCandidates: string[];
}

interface CallPerson {
  email: string;
  name: string | null;
}

interface CalendarNames {
  /** Attendee names of the best-matching event, offered to the model. */
  names: string[];
  /** Organizer missing from the attendees, offered to the model only. */
  organizerName: string | null;
  /** Attendees (never the organizer) of an event linked to this meeting by its link; empty otherwise. */
  linkedPeople: CallPerson[];
}

@Injectable()
export class SpeakerNamingService {
  private readonly logger = new Logger(SpeakerNamingService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly aiService: VercelAiService,
  ) {}

  async nameSpeakers(
    meetingId: string,
    organizationId: string,
    chunks: StoredTranscriptChunk[],
  ): Promise<Map<string, string>> {
    const labels = unnamedRemoteLabels(chunks);
    if (labels.length === 0) return new Map();

    try {
      const context = await this.loadContext(meetingId, organizationId);
      if (!context) return new Map();

      const existingNames = uniqueNames(chunks.map((chunk) => chunk.speakerDisplayName));
      const existingKeys = new Set(existingNames.map((name) => name.toLocaleLowerCase()));
      const unusedShortcut = context.shortcutCandidates.filter(
        (name) => !existingKeys.has(name.toLocaleLowerCase()),
      );
      if (context.mode === 'STANDARD' && unusedShortcut.length === 1) {
        const dominant = dominantRemoteLabel(chunks, allRemoteLabels(chunks));
        if (dominant && labels.includes(dominant)) {
          return new Map([[dominant, unusedShortcut[0]!]]);
        }
      }

      if (!this.aiService.isAvailable()) return new Map();

      const candidates =
        context.mode === 'MEETING_ROOM'
          ? uniqueNames([context.ownerName, ...context.remoteCandidates])
          : context.remoteCandidates;
      const transcript = buildNamingTranscript(
        chunks,
        context.mode === 'STANDARD' ? context.ownerName : null,
        NAMING_TRANSCRIPT_MAX_CHARS,
      );
      const { output } = await generateText({
        model: this.aiService.getLanguageModel(FAST_CLASSIFY_MODEL, {
          traceId: `speaker_naming_${meetingId}`,
          groups: { organization: organizationId },
          properties: { meetingId, labels: labels.length, candidates: candidates.length },
          privacyMode: true,
        }),
        instructions: SPEAKER_NAMING_PROMPT,
        prompt: JSON.stringify({
          labelsToName: labels,
          recorder: context.mode === 'STANDARD' ? context.ownerName : null,
          participants: candidates,
          transcript,
        }),
        output: Output.object({ schema: SpeakerNamesSchema }),
        abortSignal: AbortSignal.timeout(NAMING_TIMEOUT_MS),
        maxRetries: 1,
      });
      if (!output) return new Map();

      const names = acceptSpeakerNames(output.speakers, {
        labels,
        candidates,
        transcript,
        excludedNames: context.mode === 'STANDARD' && context.ownerName ? [context.ownerName] : [],
        usedNames: existingNames,
      });
      this.logger.log(
        `Named ${names.size}/${labels.length} speaker label(s) for meeting ${meetingId}`,
      );
      return names;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Speaker naming skipped for meeting ${meetingId}: ${message}`);
      return new Map();
    }
  }

  private async loadContext(
    meetingId: string,
    organizationId: string,
  ): Promise<NamingContext | null> {
    const [meeting] = await this.drizzle.db
      .select({
        createdBy: meetings.createdBy,
        mode: meetings.mode,
        actualStart: meetings.actualStart,
        actualEnd: meetings.actualEnd,
        scheduledStart: meetings.scheduledStart,
        scheduledEnd: meetings.scheduledEnd,
        createdAt: meetings.createdAt,
        meetingUrl: meetings.meetingUrl,
      })
      .from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.organizationId, organizationId)))
      .limit(1);
    if (!meeting) return null;

    const [owner] = meeting.createdBy
      ? await this.drizzle.db
          .select({ name: users.name, email: users.email })
          .from(users)
          .where(eq(users.id, meeting.createdBy))
          .limit(1)
      : [];
    const ownerEmail = owner?.email?.toLocaleLowerCase() ?? null;

    const participants = await this.drizzle.db
      .select({
        displayName: meetingParticipants.displayName,
        email: meetingParticipants.email,
        matchedUserId: meetingParticipants.matchedUserId,
      })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.meetingId, meetingId));

    const calendar: CalendarNames = meeting.createdBy
      ? await this.calendarAttendeeNames(meeting.createdBy, ownerEmail, meeting)
      : { names: [], organizerName: null, linkedPeople: [] };

    const ownerFirstName = owner?.name?.trim().toLocaleLowerCase().split(/\s+/u)[0];
    const notOwner = (name: string) =>
      !ownerFirstName || name.toLocaleLowerCase().split(' ')[0] !== ownerFirstName;
    const remoteParticipants = participants.filter(
      (participant) =>
        participant.matchedUserId !== meeting.createdBy &&
        participant.email?.toLocaleLowerCase() !== ownerEmail,
    );
    const attendeeCandidates = uniqueNames([
      ...remoteParticipants.map((participant) => participant.displayName),
      ...calendar.names,
    ]).filter(notOwner);
    const remoteCandidates = uniqueNames([...attendeeCandidates, calendar.organizerName]).filter(
      notOwner,
    );

    // The evidence-free shortcut needs exactly one remote person known to be on
    // this call, counted by email: participants, and attendees of a calendar
    // event linked to this meeting. That person needs a usable name.
    const callPeople = new Map<string, string | null>();
    for (const person of [
      ...remoteParticipants.map((participant) => ({
        email: participant.email,
        name: participant.displayName,
      })),
      ...calendar.linkedPeople,
    ]) {
      const email = person.email?.trim().toLocaleLowerCase();
      if (email) callPeople.set(email, callPeople.get(email) || person.name);
    }
    const [onlyPersonName] = callPeople.size === 1 ? [...callPeople.values()] : [];
    // Any other remote name (a participant without an email, an unlinked
    // event's attendee) blocks the shortcut. The organizer doesn't: they may
    // not attend at all (an assistant or a company account).
    const shortcutCandidates =
      attendeeCandidates.length === 1 ? uniqueNames([onlyPersonName]).filter(notOwner) : [];

    return {
      mode: meeting.mode,
      ownerName: owner?.name?.trim() || null,
      remoteCandidates,
      shortcutCandidates,
    };
  }

  private async calendarAttendeeNames(
    userId: string,
    ownerEmail: string | null,
    meeting: {
      actualStart: Date | null;
      actualEnd: Date | null;
      scheduledStart: Date | null;
      scheduledEnd: Date | null;
      createdAt: Date;
      meetingUrl: string | null;
    },
  ): Promise<CalendarNames> {
    const start = meeting.actualStart ?? meeting.scheduledStart ?? meeting.createdAt;
    const end = meeting.actualEnd ?? meeting.scheduledEnd ?? start;
    const events = await this.drizzle.db
      .select({
        startTime: calendarEvents.startTime,
        endTime: calendarEvents.endTime,
        meetingUrl: calendarEvents.meetingUrl,
        attendeeProfiles: calendarEvents.attendeeProfiles,
        organizerEmail: calendarEvents.organizerEmail,
        organizerDisplayName: calendarEvents.organizerDisplayName,
        selfAttendeeEmail: calendarEvents.selfAttendeeEmail,
      })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          lte(calendarEvents.startTime, new Date(end.getTime() + CALENDAR_MATCH_SLACK_MS)),
          gte(calendarEvents.endTime, new Date(start.getTime() - CALENDAR_MATCH_SLACK_MS)),
        ),
      )
      .orderBy(
        sql`abs(extract(epoch from (${calendarEvents.startTime} - ${start.toISOString()}::timestamptz)))`,
      )
      .limit(10);

    type CalendarEventRow = (typeof events)[number];
    const overlap = (event: CalendarEventRow) =>
      Math.min(event.endTime.getTime(), end.getTime()) -
      Math.max(event.startTime.getTime(), start.getTime());
    const required = Math.min(MIN_CALENDAR_OVERLAP_MS, (end.getTime() - start.getTime()) / 2);
    const overlaps = (event: CalendarEventRow) => overlap(event) > 0 && overlap(event) >= required;
    const byOverlap = (left: CalendarEventRow, right: CalendarEventRow) =>
      overlap(right) - overlap(left);
    const meetingKey = meetingUrlKey(meeting.meetingUrl);
    const linked = events.filter(
      (event) => meetingKey !== null && meetingUrlKey(event.meetingUrl) === meetingKey,
    );

    // Links get reused (Zoom personal rooms, standing Teams links), so several
    // events can share this meeting's link. Once the meeting has an end, take
    // the linked event that overlaps it most. A live meeting has no end yet, so
    // every linked event in the query window qualifies (closest start first).
    const linkedMatches =
      meeting.actualEnd || meeting.scheduledEnd ? linked.filter(overlaps).sort(byOverlap) : linked;
    const best = linkedMatches[0] ?? events.filter(overlaps).sort(byOverlap)[0];
    if (!best) return { names: [], organizerName: null, linkedPeople: [] };

    const isPerson = (event: CalendarEventRow, email: string) =>
      email !== ownerEmail &&
      email !== event.selfAttendeeEmail?.toLocaleLowerCase() &&
      !NON_PERSON_EMAIL.test(email);
    const personAttendees = (event: CalendarEventRow) =>
      (event.attendeeProfiles ?? []).filter((profile) =>
        isPerson(event, profile.email.toLocaleLowerCase()),
      );
    const attendeeKey = (event: CalendarEventRow) =>
      personAttendees(event)
        .map((profile) => profile.email.toLocaleLowerCase())
        .sort()
        .join(',');
    // When linked events with different people all qualify, we can't tell
    // which one this call is: leave naming to the evidence-gated model.
    const ambiguous = new Set(linkedMatches.map(attendeeKey)).size > 1;

    const attendees = personAttendees(best);
    // Outlook and CalDAV often leave the organizer out of the attendees. Offer
    // them to the model when they look like a person, but never use them for
    // the evidence-free shortcut: the organizer can be a shared calendar. An
    // organizer who is also an attendee is already offered under that name.
    const organizerEmail = best.organizerEmail?.toLocaleLowerCase();
    const offerOrganizer =
      !!organizerEmail &&
      isPerson(best, organizerEmail) &&
      !attendees.some((profile) => profile.email.toLocaleLowerCase() === organizerEmail);
    return {
      names: uniqueNames(attendees.map((profile) => profile.displayName)),
      organizerName: offerOrganizer ? best.organizerDisplayName : null,
      linkedPeople:
        linkedMatches.includes(best) && !ambiguous
          ? attendees.map((profile) => ({ email: profile.email, name: profile.displayName }))
          : [],
    };
  }
}
