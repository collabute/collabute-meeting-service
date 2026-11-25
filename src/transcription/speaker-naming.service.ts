import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output } from 'ai';
import { and, eq, gte, lte } from 'drizzle-orm';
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
  /** Names known to belong to this call; one of them can name the dominant voice without evidence. */
  shortcutCandidates: string[];
}

interface CalendarNames {
  /** Attendees (and the organizer when they are an attendee) of the best-matching event. */
  names: string[];
  /** Attendees of an event whose meeting link is this meeting's link; empty otherwise. */
  linkedNames: string[];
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
      if (
        context.mode === 'STANDARD' &&
        context.remoteCandidates.length === 1 &&
        unusedShortcut.length === 1
      ) {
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
      : { names: [], linkedNames: [] };

    const ownerFirstName = owner?.name?.trim().toLocaleLowerCase().split(/\s+/u)[0];
    const notOwner = (name: string) =>
      !ownerFirstName || name.toLocaleLowerCase().split(' ')[0] !== ownerFirstName;
    const remoteParticipants = participants.filter(
      (participant) =>
        participant.matchedUserId !== meeting.createdBy &&
        participant.email?.toLocaleLowerCase() !== ownerEmail,
    );
    const participantNames = remoteParticipants.map((participant) => participant.displayName);
    const remoteCandidates = uniqueNames([...participantNames, ...calendar.names]).filter(notOwner);
    // The evidence-free shortcut only trusts people known to be on this call:
    // participants, and attendees of a calendar event linked to this meeting.
    const callRemoteNames = uniqueNames([...participantNames, ...calendar.linkedNames]);
    const shortcutCandidates =
      callRemoteNames.length === 1 && callRemoteNames.every(notOwner)
        ? uniqueNames([
            ...remoteParticipants
              .filter((participant) => participant.email)
              .map((participant) => participant.displayName),
            ...calendar.linkedNames,
          ])
        : [];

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
      .limit(10);

    const overlap = (event: { startTime: Date; endTime: Date }) =>
      Math.min(event.endTime.getTime(), end.getTime()) -
      Math.max(event.startTime.getTime(), start.getTime());
    const required = Math.min(MIN_CALENDAR_OVERLAP_MS, (end.getTime() - start.getTime()) / 2);
    const meetingKey = meetingUrlKey(meeting.meetingUrl);
    const isLinked = (event: { meetingUrl: string | null }) =>
      meetingKey !== null && meetingUrlKey(event.meetingUrl) === meetingKey;
    const overlapping = events
      .filter((event) => overlap(event) > 0 && overlap(event) >= required)
      .sort((left, right) => overlap(right) - overlap(left));
    const best = overlapping.find(isLinked) ?? overlapping[0];
    if (!best) return { names: [], linkedNames: [] };

    const selfEmails = new Set(
      [ownerEmail, best.selfAttendeeEmail?.toLocaleLowerCase()].filter(Boolean),
    );
    const attendees = (best.attendeeProfiles ?? []).filter((profile) => {
      const email = profile.email.toLocaleLowerCase();
      return !selfEmails.has(email) && !NON_PERSON_EMAIL.test(email);
    });
    const attendeeNames = uniqueNames(attendees.map((profile) => profile.displayName));
    // The organizer can be a shared or company calendar ("The Doers Company");
    // only offer it when the organizer is also a person attending.
    const organizerEmail = best.organizerEmail?.toLocaleLowerCase();
    const organizerAttends = attendees.some(
      (profile) => profile.email.toLocaleLowerCase() === organizerEmail,
    );
    return {
      names: uniqueNames([...attendeeNames, organizerAttends ? best.organizerDisplayName : null]),
      linkedNames: isLinked(best) ? attendeeNames : [],
    };
  }
}
