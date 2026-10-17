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
  buildNamingTranscript,
  uniqueNames,
  unnamedRemoteLabels,
} from './speaker-naming.util';

const NAMING_TRANSCRIPT_MAX_CHARS = 24_000;
const NAMING_TIMEOUT_MS = 20_000;
const CALENDAR_MATCH_SLACK_MS = 15 * 60 * 1000;

const SPEAKER_NAMING_PROMPT = `You name the speakers in a meeting transcript.

Lines start with a speaker label. "me" is the person who recorded the meeting; their name is given when known. Labels like "them-0" and "them-1" are other voices separated by diarization, so one person can appear under more than one label.

For each label you are asked about, give the person's name only when the transcript shows who it is: they introduce themselves, someone greets or addresses them by name and they answer, or they are the only listed participant who fits. Use a listed participant's full name when one matches. Otherwise name is null.

evidence is one line copied exactly from the transcript that shows it, or null. confidence is 0 to 1. Do not guess from voice, topic, or job role alone.`;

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
  remoteCandidates: string[];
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

      if (context.mode === 'STANDARD' && context.remoteCandidates.length === 1) {
        const name = context.remoteCandidates[0]!;
        return new Map(labels.map((label) => [label, name]));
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

      const names = acceptSpeakerNames(output.speakers, { labels, candidates, transcript });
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

    const calendarNames = meeting.createdBy
      ? await this.calendarAttendeeNames(meeting.createdBy, ownerEmail, meeting)
      : [];

    const ownerKey = owner?.name?.trim().toLocaleLowerCase();
    const remoteCandidates = uniqueNames([
      ...participants
        .filter(
          (participant) =>
            participant.matchedUserId !== meeting.createdBy &&
            participant.email?.toLocaleLowerCase() !== ownerEmail,
        )
        .map((participant) => participant.displayName),
      ...calendarNames,
    ]).filter((name) => name.toLocaleLowerCase() !== ownerKey);

    return {
      mode: meeting.mode,
      ownerName: owner?.name?.trim() || null,
      remoteCandidates,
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
    },
  ): Promise<string[]> {
    const start = meeting.actualStart ?? meeting.scheduledStart ?? meeting.createdAt;
    const end = meeting.actualEnd ?? meeting.scheduledEnd ?? start;
    const events = await this.drizzle.db
      .select({
        startTime: calendarEvents.startTime,
        endTime: calendarEvents.endTime,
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
    const best = [...events].sort((left, right) => overlap(right) - overlap(left))[0];
    if (!best) return [];

    const selfEmails = new Set(
      [ownerEmail, best.selfAttendeeEmail?.toLocaleLowerCase()].filter(Boolean),
    );
    return [
      ...(best.attendeeProfiles ?? [])
        .filter((profile) => !selfEmails.has(profile.email.toLocaleLowerCase()))
        .map((profile) => profile.displayName),
      best.organizerEmail && !selfEmails.has(best.organizerEmail.toLocaleLowerCase())
        ? best.organizerDisplayName
        : null,
    ].filter((name): name is string => Boolean(name?.trim()));
  }
}
