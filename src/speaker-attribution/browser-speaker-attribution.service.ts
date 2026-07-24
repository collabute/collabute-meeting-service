import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, or } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { RequestUser } from '../common';
import {
  browserCompanionInstallations,
  browserSpeakerObservations,
  DrizzleService,
  meetingCaptureConsentReceipts,
  meetingCaptureDisclosures,
  meetingCaptureSessions,
  meetingParticipants,
  meetings,
  transcriptionSegments,
  transcriptions,
} from '../database';
import { transcriptContentSha256 } from '../database/schema/meeting-capture-attribution.contracts';
import { RedisService } from '../redis';
import type { BrowserSpeakerObservationsInput } from '../capture/api/capture-api.schemas';
import {
  browserSpeakerBindingWindow,
  resolveBrowserSpeakerName,
  type BrowserSpeakerTimelineEvent,
} from '../transcription/browser-speaker-attribution.util';
import {
  buildReconciledTranscript,
  isBrowserReconciliationCandidate,
  segmentEpochRange,
} from './browser-speaker-reconciliation.util';

const UNBOUND_RETENTION_MS = 8 * 60 * 60 * 1000;
const BOUND_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FUTURE_CLOCK_SKEW_MS = 30_000;
const REDIS_TIMELINE_TTL_SECONDS = 7 * 24 * 60 * 60;
const LOOKBACK_MS = 30_000;
const MAX_LOCAL_MEETING_DURATION_MS = 12 * 60 * 60 * 1000;

type MeetingContext = {
  organizationId: string;
  userId: string;
  canonicalTargetSha256: string;
};

@Injectable()
export class BrowserSpeakerAttributionService {
  private readonly logger = new Logger(BrowserSpeakerAttributionService.name);
  private readonly meetingContexts = new Map<
    string,
    { value: MeetingContext | null; expiresAt: number }
  >();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly redis: RedisService,
  ) {}

  async ingest(user: RequestUser, input: BrowserSpeakerObservationsInput) {
    const provenance = user.captureProvenance;
    if (
      !provenance ||
      provenance.surface !== 'BROWSER_EXTENSION' ||
      provenance.organizationId !== user.organizationId ||
      provenance.userId !== user.id
    ) {
      throw new ForbiddenException('Only a paired browser companion can report speakers.');
    }

    const now = Date.now();
    if (
      input.events.some(
        (event) =>
          event.observedAt < now - UNBOUND_RETENTION_MS ||
          event.observedAt > now + FUTURE_CLOCK_SKEW_MS,
      )
    ) {
      throw new ForbiddenException('Speaker observations are outside the accepted time window.');
    }

    const [installation] = await this.drizzle.db
      .select({ id: browserCompanionInstallations.id })
      .from(browserCompanionInstallations)
      .where(
        and(
          eq(browserCompanionInstallations.id, provenance.clientSessionId),
          eq(browserCompanionInstallations.organizationId, user.organizationId),
          eq(browserCompanionInstallations.userId, user.id),
          isNull(browserCompanionInstallations.revokedAt),
        ),
      )
      .limit(1);
    if (!installation) {
      throw new ForbiddenException('Browser companion authentication is no longer active.');
    }
    if (
      !(await this.hasCurrentSpeakerAttributionConsent({
        organizationId: user.organizationId,
        userId: user.id,
        installationId: installation.id,
        now: new Date(now),
      }))
    ) {
      throw new ForbiddenException(
        'Reconnect Browser Companion to enable participant speaker labels.',
      );
    }

    const canonicalTargetSha256 = this.hash(input.meetingUrl);
    const captureSession = input.captureId
      ? await this.requireCaptureSession(user, input.captureId, canonicalTargetSha256)
      : null;
    const localMeeting =
      !input.captureId && !captureSession
        ? await this.findActiveLocalMeeting(user, input.meetingUrl, input.events[0]!.observedAt)
        : null;
    const meetingId = captureSession?.meetingId ?? localMeeting?.id ?? null;
    const expiry = new Date(now + (meetingId ? BOUND_RETENTION_MS : UNBOUND_RETENTION_MS));
    const inserted = await this.drizzle.db
      .insert(browserSpeakerObservations)
      .values(
        input.events.map((event) => ({
          organizationId: user.organizationId,
          userId: user.id,
          installationId: installation.id,
          captureSessionId: captureSession?.id ?? null,
          meetingId,
          canonicalTargetSha256,
          batchId: input.batchId,
          eventId: event.eventId,
          sequence: event.sequence,
          eventType: event.type,
          observedAt: new Date(event.observedAt),
          speakerDisplayName: event.type === 'ACTIVE_SPEAKER_CHANGED' ? event.displayName : null,
          participantNames: event.type === 'PARTICIPANTS_SEEN' ? event.participantNames : null,
          participantCount: event.type === 'PARTICIPANTS_SEEN' ? event.participantCount : null,
          expiresAt: expiry,
          boundAt: meetingId ? new Date(now) : null,
        })),
      )
      .onConflictDoNothing()
      .returning({ eventId: browserSpeakerObservations.eventId });

    if (meetingId) {
      await this.bindEarlierObservations({
        meetingId,
        organizationId: user.organizationId,
        userId: user.id,
        installationId: installation.id,
        captureSessionId: captureSession?.id ?? null,
        canonicalTargetSha256,
        now,
        window: browserSpeakerBindingWindow({
          requestedAt: captureSession?.requestedAt,
          startedAt: captureSession?.startedAt,
          endedAt: captureSession?.endedAt,
          actualStart: localMeeting?.actualStart,
          actualEnd: localMeeting?.actualEnd,
          now: new Date(now),
        }),
      });
      await this.projectParticipantNames(meetingId);
      this.meetingContexts.delete(meetingId);
    }
    await this.cacheRecentTimeline({
      meetingId,
      organizationId: user.organizationId,
      userId: user.id,
      canonicalTargetSha256,
    });
    if (meetingId && input.events.some((event) => event.type === 'MEETING_ENDED')) {
      await this.reconcileMeeting(meetingId);
    }

    return {
      accepted: inserted.length,
      replayed: input.events.length - inserted.length,
      boundMeetingId: meetingId,
    };
  }

  async resolveDisplayName(input: {
    meetingId: string;
    startTime: number;
    endTime: number;
    source: 'system' | 'microphone';
    providerDisplayName?: string | null;
  }): Promise<string | null> {
    if (input.providerDisplayName?.trim()) return input.providerDisplayName.trim();
    if (input.source !== 'system') return null;
    try {
      const context = await this.getMeetingContext(input.meetingId);
      if (!context) return null;
      const startMs =
        input.startTime < 1_000_000_000_000 ? input.startTime * 1000 : input.startTime;
      const endMs = input.endTime < 1_000_000_000_000 ? input.endTime * 1000 : input.endTime;
      const timeline = await this.loadTimeline(input.meetingId, context, startMs, endMs);
      return resolveBrowserSpeakerName(timeline, startMs, endMs);
    } catch (error) {
      this.logger.warn(
        `Speaker attribution fallback for meeting ${input.meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  async reconcileMeeting(meetingId: string): Promise<number> {
    try {
      return await this.reconcilePersistedMeeting(meetingId);
    } catch (error) {
      this.logger.warn(
        `Saved speaker reconciliation for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    }
  }

  @Cron('23 * * * *')
  async deleteExpiredObservations(): Promise<void> {
    await this.drizzle.db
      .delete(browserSpeakerObservations)
      .where(lte(browserSpeakerObservations.expiresAt, new Date()));
  }

  private async reconcilePersistedMeeting(meetingId: string): Promise<number> {
    const context = await this.getMeetingContext(meetingId);
    if (!context) return 0;
    const [transcription] = await this.drizzle.db
      .select({
        id: transcriptions.id,
        source: transcriptions.source,
        captureSessionId: transcriptions.captureSessionId,
      })
      .from(transcriptions)
      .where(
        and(
          eq(transcriptions.meetingId, meetingId),
          eq(transcriptions.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (!transcription) return 0;

    const segments = await this.drizzle.db
      .select({
        id: transcriptionSegments.id,
        text: transcriptionSegments.text,
        startTime: transcriptionSegments.startTime,
        endTime: transcriptionSegments.endTime,
        providerStartAt: transcriptionSegments.providerStartAt,
        providerEndAt: transcriptionSegments.providerEndAt,
        speakerLabel: transcriptionSegments.speakerLabel,
        speakerDisplayName: transcriptionSegments.speakerDisplayName,
        providerAttributionSource: transcriptionSegments.providerAttributionSource,
      })
      .from(transcriptionSegments)
      .where(eq(transcriptionSegments.transcriptionId, transcription.id))
      .orderBy(
        asc(transcriptionSegments.sourceOrdinal),
        asc(transcriptionSegments.sequenceNumber),
        asc(transcriptionSegments.startTime),
      );
    const candidates = segments.filter((segment) =>
      isBrowserReconciliationCandidate({
        transcriptionSource: transcription.source,
        speakerLabel: segment.speakerLabel,
        speakerDisplayName: segment.speakerDisplayName,
        providerAttributionSource: segment.providerAttributionSource,
      }),
    );
    if (candidates.length === 0) return 0;

    let captureStartedAt: Date | null = null;
    if (transcription.source === 'RECALL_CANONICAL') {
      const [[session], [meeting]] = await Promise.all([
        transcription.captureSessionId
          ? this.drizzle.db
              .select({ startedAt: meetingCaptureSessions.startedAt })
              .from(meetingCaptureSessions)
              .where(
                and(
                  eq(meetingCaptureSessions.id, transcription.captureSessionId),
                  eq(meetingCaptureSessions.organizationId, context.organizationId),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
        this.drizzle.db
          .select({ actualStart: meetings.actualStart })
          .from(meetings)
          .where(
            and(eq(meetings.id, meetingId), eq(meetings.organizationId, context.organizationId)),
          )
          .limit(1),
      ]);
      captureStartedAt = session?.startedAt ?? meeting?.actualStart ?? null;
    }

    const ranged = candidates
      .map((segment) => ({
        segment,
        range: segmentEpochRange(segment, transcription.source, captureStartedAt),
      }))
      .filter(
        (
          item,
        ): item is {
          segment: (typeof candidates)[number];
          range: { startMs: number; endMs: number };
        } => Boolean(item.range),
      );
    if (ranged.length === 0) return 0;
    const timeline = await this.loadTimeline(
      meetingId,
      context,
      Math.min(...ranged.map((item) => item.range.startMs)),
      Math.max(...ranged.map((item) => item.range.endMs)),
    );
    const replacements = new Map<string, string>();
    for (const item of ranged) {
      const displayName = resolveBrowserSpeakerName(timeline, item.range.startMs, item.range.endMs);
      if (displayName && displayName !== item.segment.speakerDisplayName?.trim()) {
        replacements.set(item.segment.id, displayName);
      }
    }
    if (replacements.size === 0) return 0;

    await this.drizzle.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(
          and(
            eq(transcriptions.id, transcription.id),
            eq(transcriptions.organizationId, context.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!locked) return;

      for (const [segmentId, displayName] of replacements) {
        await tx
          .update(transcriptionSegments)
          .set({ speakerDisplayName: displayName })
          .where(
            and(
              eq(transcriptionSegments.id, segmentId),
              eq(transcriptionSegments.transcriptionId, transcription.id),
            ),
          );
      }
      const reconciledSegments = segments.map((segment) => ({
        ...segment,
        speakerDisplayName: replacements.get(segment.id) ?? segment.speakerDisplayName,
      }));
      const fullText = buildReconciledTranscript(transcription.source, reconciledSegments);
      await tx
        .update(transcriptions)
        .set({
          fullText,
          ...(transcription.source === 'RECALL_CANONICAL'
            ? { captureContentSha256: transcriptContentSha256(fullText) }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(transcriptions.id, transcription.id));
    });
    return replacements.size;
  }

  private async hasCurrentSpeakerAttributionConsent(input: {
    organizationId: string;
    userId: string;
    installationId: string;
    now: Date;
  }): Promise<boolean> {
    const [disclosure] = await this.drizzle.db
      .select({
        id: meetingCaptureDisclosures.id,
        version: meetingCaptureDisclosures.version,
        sha256: meetingCaptureDisclosures.sha256,
      })
      .from(meetingCaptureDisclosures)
      .where(
        and(
          eq(meetingCaptureDisclosures.surface, 'BROWSER_EXTENSION'),
          lte(meetingCaptureDisclosures.publishedAt, input.now),
          isNull(meetingCaptureDisclosures.revokedAt),
          or(
            isNull(meetingCaptureDisclosures.expiresAt),
            gt(meetingCaptureDisclosures.expiresAt, input.now),
          ),
        ),
      )
      .orderBy(desc(meetingCaptureDisclosures.publishedAt))
      .limit(1);
    if (!disclosure) return false;

    const [receipt] = await this.drizzle.db
      .select({
        disclosureVersion: meetingCaptureConsentReceipts.disclosureVersion,
        disclosureSha256: meetingCaptureConsentReceipts.disclosureSha256,
        acceptedAt: meetingCaptureConsentReceipts.acceptedAt,
      })
      .from(meetingCaptureConsentReceipts)
      .where(
        and(
          eq(meetingCaptureConsentReceipts.organizationId, input.organizationId),
          eq(meetingCaptureConsentReceipts.userId, input.userId),
          eq(meetingCaptureConsentReceipts.surface, 'BROWSER_EXTENSION'),
          eq(meetingCaptureConsentReceipts.acceptedClientSessionId, input.installationId),
          eq(meetingCaptureConsentReceipts.disclosureId, disclosure.id),
          eq(meetingCaptureConsentReceipts.action, 'GRANTED'),
          isNull(meetingCaptureConsentReceipts.revokedAt),
          gt(meetingCaptureConsentReceipts.expiresAt, input.now),
        ),
      )
      .orderBy(desc(meetingCaptureConsentReceipts.acceptedAt))
      .limit(1);
    return Boolean(
      receipt?.acceptedAt &&
      receipt.disclosureVersion === disclosure.version &&
      receipt.disclosureSha256 === disclosure.sha256,
    );
  }

  private async requireCaptureSession(
    user: RequestUser,
    captureId: string,
    canonicalTargetSha256: string,
  ) {
    const [session] = await this.drizzle.db
      .select({
        id: meetingCaptureSessions.id,
        meetingId: meetingCaptureSessions.meetingId,
        requestedAt: meetingCaptureSessions.requestedAt,
        startedAt: meetingCaptureSessions.startedAt,
        endedAt: meetingCaptureSessions.endedAt,
      })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.id, captureId),
          eq(meetingCaptureSessions.organizationId, user.organizationId),
          eq(meetingCaptureSessions.createdBy, user.id),
          eq(meetingCaptureSessions.meetingUrlSha256, canonicalTargetSha256),
        ),
      )
      .limit(1);
    if (!session) {
      throw new ForbiddenException({
        code: 'BROWSER_SPEAKER_CAPTURE_MISMATCH',
        message: 'Speaker observations do not match this capture.',
      });
    }
    return session;
  }

  private async findActiveLocalMeeting(
    user: RequestUser,
    meetingUrl: string,
    observedAt: number,
  ): Promise<{
    id: string;
    actualStart: Date | null;
    actualEnd: Date | null;
  } | null> {
    const observed = new Date(observedAt);
    const [meeting] = await this.drizzle.db
      .select({
        id: meetings.id,
        actualStart: meetings.actualStart,
        actualEnd: meetings.actualEnd,
      })
      .from(meetings)
      .where(
        and(
          eq(meetings.organizationId, user.organizationId),
          eq(meetings.createdBy, user.id),
          eq(meetings.meetingUrl, meetingUrl),
          inArray(meetings.status, ['IN_PROGRESS', 'PROCESSING']),
          lte(meetings.actualStart, new Date(observedAt + 5 * 60 * 1000)),
          gte(meetings.actualStart, new Date(observedAt - MAX_LOCAL_MEETING_DURATION_MS)),
          or(isNull(meetings.actualEnd), gte(meetings.actualEnd, observed)),
        ),
      )
      .orderBy(desc(meetings.actualStart))
      .limit(1);
    return meeting ?? null;
  }

  private async bindEarlierObservations(input: {
    meetingId: string;
    organizationId: string;
    userId: string;
    installationId: string;
    captureSessionId: string | null;
    canonicalTargetSha256: string;
    now: number;
    window: { from: Date; to: Date };
  }): Promise<void> {
    await this.drizzle.db
      .update(browserSpeakerObservations)
      .set({
        meetingId: input.meetingId,
        ...(input.captureSessionId ? { captureSessionId: input.captureSessionId } : {}),
        boundAt: new Date(input.now),
        expiresAt: new Date(input.now + BOUND_RETENTION_MS),
      })
      .where(
        and(
          eq(browserSpeakerObservations.organizationId, input.organizationId),
          eq(browserSpeakerObservations.userId, input.userId),
          eq(browserSpeakerObservations.installationId, input.installationId),
          eq(browserSpeakerObservations.canonicalTargetSha256, input.canonicalTargetSha256),
          isNull(browserSpeakerObservations.meetingId),
          input.captureSessionId
            ? or(
                isNull(browserSpeakerObservations.captureSessionId),
                eq(browserSpeakerObservations.captureSessionId, input.captureSessionId),
              )
            : isNull(browserSpeakerObservations.captureSessionId),
          gte(browserSpeakerObservations.observedAt, input.window.from),
          lte(browserSpeakerObservations.observedAt, input.window.to),
        ),
      );
  }

  private async projectParticipantNames(meetingId: string): Promise<void> {
    const [events, existing] = await Promise.all([
      this.drizzle.db
        .select({
          id: browserSpeakerObservations.id,
          observedAt: browserSpeakerObservations.observedAt,
          participantNames: browserSpeakerObservations.participantNames,
        })
        .from(browserSpeakerObservations)
        .where(
          and(
            eq(browserSpeakerObservations.meetingId, meetingId),
            eq(browserSpeakerObservations.eventType, 'PARTICIPANTS_SEEN'),
          ),
        )
        .orderBy(asc(browserSpeakerObservations.observedAt)),
      this.drizzle.db
        .select({
          displayName: meetingParticipants.displayName,
          browserNormalizedNameSha256: meetingParticipants.browserNormalizedNameSha256,
        })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.meetingId, meetingId)),
    ]);
    const known = new Set(
      existing.map(
        (participant) =>
          participant.browserNormalizedNameSha256 ??
          this.hash(this.normalizeName(participant.displayName)),
      ),
    );
    for (const event of events) {
      for (const displayName of event.participantNames ?? []) {
        const normalizedHash = this.hash(this.normalizeName(displayName));
        if (known.has(normalizedHash)) continue;
        await this.drizzle.db
          .insert(meetingParticipants)
          .values({
            meetingId,
            displayName,
            joinedAt: event.observedAt,
            browserObservedAt: event.observedAt,
            browserNormalizedNameSha256: normalizedHash,
            browserObservationId: event.id,
          })
          .onConflictDoNothing();
        known.add(normalizedHash);
      }
    }
  }

  private async cacheRecentTimeline(input: {
    meetingId: string | null;
    organizationId: string;
    userId: string;
    canonicalTargetSha256: string;
  }): Promise<void> {
    if (!this.redis.isAvailable() || !input.meetingId) return;
    const cutoff = Date.now() - UNBOUND_RETENTION_MS;
    const rows = await this.drizzle.db
      .select({
        eventId: browserSpeakerObservations.eventId,
        eventType: browserSpeakerObservations.eventType,
        observedAt: browserSpeakerObservations.observedAt,
        displayName: browserSpeakerObservations.speakerDisplayName,
      })
      .from(browserSpeakerObservations)
      .where(
        and(
          eq(browserSpeakerObservations.organizationId, input.organizationId),
          eq(browserSpeakerObservations.userId, input.userId),
          eq(browserSpeakerObservations.meetingId, input.meetingId),
          inArray(browserSpeakerObservations.eventType, [
            'ACTIVE_SPEAKER_CHANGED',
            'MEETING_ENDED',
          ]),
          gte(browserSpeakerObservations.observedAt, new Date(cutoff)),
        ),
      )
      .orderBy(asc(browserSpeakerObservations.observedAt));
    const meetingKey = this.meetingTimelineKey(input.meetingId);
    await this.redis.zremRangeByScore(meetingKey, '-inf', cutoff - 1);
    for (const row of rows) {
      const member = JSON.stringify({
        eventId: row.eventId,
        observedAt: row.observedAt.getTime(),
        displayName: row.eventType === 'ACTIVE_SPEAKER_CHANGED' ? row.displayName : null,
      });
      await this.redis.zadd(meetingKey, row.observedAt.getTime(), member);
    }
    await this.redis.expire(meetingKey, REDIS_TIMELINE_TTL_SECONDS);
  }

  private async loadTimeline(
    meetingId: string,
    context: MeetingContext,
    startMs: number,
    endMs: number,
  ): Promise<BrowserSpeakerTimelineEvent[]> {
    const min = startMs - LOOKBACK_MS;
    if (this.redis.isAvailable()) {
      const members = await this.redis.zrangeByScore(
        this.meetingTimelineKey(meetingId),
        min,
        endMs,
      );
      const timeline = members
        .map((member) => {
          try {
            return JSON.parse(member) as BrowserSpeakerTimelineEvent & { eventId?: string };
          } catch {
            return null;
          }
        })
        .filter((event): event is BrowserSpeakerTimelineEvent => Boolean(event));
      if (timeline.length > 0) return timeline;
    }

    const rows = await this.drizzle.db
      .select({
        eventType: browserSpeakerObservations.eventType,
        observedAt: browserSpeakerObservations.observedAt,
        displayName: browserSpeakerObservations.speakerDisplayName,
      })
      .from(browserSpeakerObservations)
      .where(
        and(
          eq(browserSpeakerObservations.organizationId, context.organizationId),
          eq(browserSpeakerObservations.userId, context.userId),
          eq(browserSpeakerObservations.meetingId, meetingId),
          inArray(browserSpeakerObservations.eventType, [
            'ACTIVE_SPEAKER_CHANGED',
            'MEETING_ENDED',
          ]),
          gte(browserSpeakerObservations.observedAt, new Date(min)),
          lte(browserSpeakerObservations.observedAt, new Date(endMs)),
        ),
      )
      .orderBy(asc(browserSpeakerObservations.observedAt));
    return rows.map((row) => ({
      observedAt: row.observedAt.getTime(),
      displayName: row.eventType === 'ACTIVE_SPEAKER_CHANGED' ? row.displayName : null,
    }));
  }

  private async getMeetingContext(meetingId: string): Promise<MeetingContext | null> {
    const cached = this.meetingContexts.get(meetingId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const [meeting] = await this.drizzle.db
      .select({
        organizationId: meetings.organizationId,
        userId: meetings.createdBy,
        meetingUrl: meetings.meetingUrl,
      })
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);
    const value =
      meeting?.userId && meeting.meetingUrl
        ? {
            organizationId: meeting.organizationId,
            userId: meeting.userId,
            canonicalTargetSha256: this.hash(meeting.meetingUrl),
          }
        : null;
    this.meetingContexts.set(meetingId, { value, expiresAt: Date.now() + 60_000 });
    return value;
  }

  private meetingTimelineKey(meetingId: string): string {
    return `browser-speakers:meeting:${meetingId}`;
  }

  private normalizeName(value: string): string {
    return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
  }

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }
}
