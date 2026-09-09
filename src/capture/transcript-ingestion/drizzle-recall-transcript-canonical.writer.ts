import { Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  DrizzleService,
  calendarEvents,
  meetingCaptureAttempts,
  meetingCaptureOwnerships,
  meetingCaptureParticipants,
  meetingCaptureSessions,
  meetingCaptureTranscriptRevisions,
  meetingSearchChunks,
  meetings,
  members,
  transcriptionSegments,
  transcriptions,
  users,
} from '../../database';
import {
  encryptParticipantEmail,
  normalizedEmailHmacSha256,
  transcriptContentSha256,
} from '../../database/schema/meeting-capture-attribution.contracts';
import { createId } from '../../database/schema/utils';
import type { ClaimedTranscriptIngestionJob } from './transcript-ingestion-job.repository';
import type {
  CalendarIdentityCandidate,
  ParsedRecallFinalTranscript,
} from './transcript-ingestion.types';
import type { RecallTranscriptCanonicalWriter } from './recall-transcript-ingestion.executor';
import { enqueueTranscriptReindexInTransaction } from './transcript-reindex-outbox';
import { enqueueMeetingProcessingInTransaction } from '../../inngest/meeting-processing-enqueue';
import type { BrowserSpeakerAttribution } from '../../speaker-attribution/browser-speaker-attribution.types';
import {
  recallSegmentEpochSeconds,
  resolveRecallSpeakerDisplayName,
} from './recall-browser-speaker-attribution.util';

export interface ParticipantEmailEncryptionConfig {
  hmacSecret: string;
  keyVersion: number;
  key: Buffer;
  piiRetentionMs: number;
}

/**
 * The only production writer for Recall final transcripts. It deliberately
 * accepts parsed values only; no signed URL or raw provider payload can reach
 * this persistence boundary.
 */
@Injectable()
export class DrizzleRecallTranscriptCanonicalWriter implements RecallTranscriptCanonicalWriter {
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly email: ParticipantEmailEncryptionConfig,
    private readonly browserSpeakerAttribution?: BrowserSpeakerAttribution,
  ) {}

  async calendarCandidates(input: {
    organizationId: string;
    sessionId: string;
  }): Promise<readonly CalendarIdentityCandidate[]> {
    const [session] = await this.drizzle.db
      .select({ calendarEventId: meetingCaptureSessions.calendarEventId })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.id, input.sessionId),
          eq(meetingCaptureSessions.organizationId, input.organizationId),
        ),
      )
      .limit(1);
    if (!session?.calendarEventId) return [];
    const [event] = await this.drizzle.db
      .select({ attendees: calendarEvents.attendees, selfEmail: calendarEvents.selfAttendeeEmail })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.id, session.calendarEventId),
          eq(calendarEvents.organizationId, input.organizationId),
        ),
      )
      .limit(1);
    const invited = new Set(
      [...(event?.attendees ?? []), event?.selfEmail ?? '']
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean),
    );
    if (!invited.size) return [];
    const rows = await this.drizzle.db
      .select({ membershipId: members.id, userId: users.id, email: users.email })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.organizationId, input.organizationId));
    return rows
      .filter((row) => invited.has(row.email.trim().toLowerCase()))
      .map((row) => ({
        organizationId: input.organizationId,
        membershipId: row.membershipId,
        userId: row.userId,
        normalizedEmailHmacSha256: normalizedEmailHmacSha256(
          row.email,
          input.organizationId,
          this.email.hmacSecret,
        ) as string,
      }));
  }

  async persistCanonical(input: {
    claim: ClaimedTranscriptIngestionJob;
    transcript: ParsedRecallFinalTranscript;
    downloadedAt: Date;
  }): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      // Lock the authority lineage before any mutable projection row. If BOT
      // ownership has moved to LOCAL or another BOT generation, no part of the
      // provider result is persisted.
      const [session] = await tx
        .select()
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, input.claim.sessionId),
            eq(meetingCaptureSessions.organizationId, input.claim.organizationId),
            eq(meetingCaptureSessions.meetingId, input.claim.meetingId),
          ),
        )
        .limit(1)
        .for('update');
      const [attempt] = await tx
        .select()
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, input.claim.attemptId),
            eq(meetingCaptureAttempts.organizationId, input.claim.organizationId),
            eq(meetingCaptureAttempts.sessionId, input.claim.sessionId),
            eq(meetingCaptureAttempts.providerAttemptId, input.claim.providerAttemptId),
            eq(meetingCaptureAttempts.provider, 'recall'),
          ),
        )
        .limit(1)
        .for('update');
      const [ownership] = session?.occurrenceId
        ? await tx
            .select()
            .from(meetingCaptureOwnerships)
            .where(
              and(
                eq(meetingCaptureOwnerships.organizationId, input.claim.organizationId),
                eq(meetingCaptureOwnerships.occurrenceId, session.occurrenceId),
              ),
            )
            .limit(1)
            .for('update')
        : [];
      if (
        !session?.occurrenceId ||
        !attempt ||
        !ownership ||
        ownership.ownerMode !== 'BOT' ||
        !['ACTIVE', 'RELEASING', 'COMPLETED'].includes(ownership.state) ||
        attempt.botAuthorityId === null ||
        attempt.botOccurrenceId !== session.occurrenceId ||
        attempt.botOwnershipGeneration === null ||
        attempt.botOwnershipGeneration !== input.claim.ownershipGeneration ||
        ownership.generation !== attempt.botOwnershipGeneration
      ) {
        throw new Error('Recall transcript BOT authority generation is stale');
      }
      const [meeting] = await tx
        .select({
          id: meetings.id,
          actualStart: meetings.actualStart,
        })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.claim.meetingId),
            eq(meetings.organizationId, input.claim.organizationId),
            eq(meetings.captureOccurrenceId, session.occurrenceId),
          ),
        )
        .limit(1)
        .for('update');
      if (!meeting) throw new Error('Recall transcript canonical meeting is stale');

      const now = input.downloadedAt;
      const [existingRevision] = await tx
        .select()
        .from(meetingCaptureTranscriptRevisions)
        .where(
          and(
            eq(meetingCaptureTranscriptRevisions.organizationId, input.claim.organizationId),
            eq(meetingCaptureTranscriptRevisions.provider, 'recall'),
            eq(
              meetingCaptureTranscriptRevisions.providerRecordingId,
              input.transcript.providerRecordingId,
            ),
            eq(
              meetingCaptureTranscriptRevisions.providerRevision,
              input.transcript.providerRevision,
            ),
          ),
        )
        .limit(1)
        .for('update');
      if (
        existingRevision?.contentSha256 !== null &&
        existingRevision?.contentSha256 !== input.transcript.contentSha256 &&
        existingRevision?.status === 'CANONICAL'
      ) {
        throw new Error('Recall transcript immutable revision conflicts');
      }
      const [currentRevision] = await tx
        .select()
        .from(meetingCaptureTranscriptRevisions)
        .where(
          and(
            eq(meetingCaptureTranscriptRevisions.organizationId, input.claim.organizationId),
            eq(meetingCaptureTranscriptRevisions.sessionId, input.claim.sessionId),
            eq(meetingCaptureTranscriptRevisions.status, 'CANONICAL'),
          ),
        )
        .orderBy(desc(meetingCaptureTranscriptRevisions.providerRevision))
        .limit(1)
        .for('update');
      const [currentProjection] = await tx
        .select()
        .from(transcriptions)
        .where(
          and(
            eq(transcriptions.organizationId, input.claim.organizationId),
            eq(transcriptions.meetingId, input.claim.meetingId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        existingRevision &&
        existingRevision.id === currentRevision?.id &&
        existingRevision.sessionId === input.claim.sessionId &&
        existingRevision.attemptId === input.claim.attemptId &&
        existingRevision.status === 'CANONICAL' &&
        existingRevision.contentSha256 === input.transcript.contentSha256 &&
        currentProjection?.captureTranscriptRevisionId === existingRevision.id &&
        currentProjection.source === 'RECALL_CANONICAL' &&
        currentProjection.captureRevisionLinkState === 'CURRENT_CANONICAL' &&
        currentProjection.isCanonical
      ) {
        return;
      }
      const browserFallbackNames = await this.resolveUnknownBrowserSpeakers(input);
      const projectedFullText = browserFallbackNames.some(Boolean)
        ? this.buildProjectedFullText(input.transcript, browserFallbackNames)
        : input.transcript.fullText;
      const projectedContentSha256 = transcriptContentSha256(projectedFullText);
      const revisionId = existingRevision?.id ?? createId();
      if (!existingRevision) {
        await tx.insert(meetingCaptureTranscriptRevisions).values({
          id: revisionId,
          organizationId: input.claim.organizationId,
          sessionId: input.claim.sessionId,
          attemptId: input.claim.attemptId,
          provider: 'recall',
          providerRecordingId: input.transcript.providerRecordingId,
          providerTranscriptId: input.transcript.providerTranscriptId,
          providerRevision: input.transcript.providerRevision,
          status: 'PENDING',
          requestedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }
      await tx
        .update(meetingCaptureTranscriptRevisions)
        .set({
          status: 'DOWNLOADED',
          artifactId: input.claim.artifactId,
          contentSha256: input.transcript.contentSha256,
          downloadedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetingCaptureTranscriptRevisions.id, revisionId),
            eq(meetingCaptureTranscriptRevisions.organizationId, input.claim.organizationId),
          ),
        );
      await tx
        .update(meetingCaptureTranscriptRevisions)
        .set({ status: 'PARSED', parsedAt: now, updatedAt: now })
        .where(
          and(
            eq(meetingCaptureTranscriptRevisions.id, revisionId),
            eq(meetingCaptureTranscriptRevisions.organizationId, input.claim.organizationId),
          ),
        );

      for (const participant of input.transcript.participants) {
        const emailEncrypted = participant.normalizedEmail
          ? encryptParticipantEmail({
              email: participant.normalizedEmail,
              keyVersion: this.email.keyVersion,
              key: this.email.key,
              context: {
                organizationId: input.claim.organizationId,
                provider: 'recall',
                providerRecordingId: input.transcript.providerRecordingId,
                providerParticipantId: participant.providerParticipantId,
              },
            })
          : null;
        await tx
          .insert(meetingCaptureParticipants)
          .values({
            id: createId(),
            organizationId: input.claim.organizationId,
            sessionId: input.claim.sessionId,
            attemptId: input.claim.attemptId,
            provider: 'recall',
            providerRecordingId: input.transcript.providerRecordingId,
            providerParticipantId: participant.providerParticipantId,
            isUnknown: participant.isUnknown,
            displayName: participant.displayName,
            platform: participant.platform,
            isHost: participant.isHost,
            extraData: participant.extraData,
            emailEncrypted,
            emailEncryptionKeyVersion: emailEncrypted ? this.email.keyVersion : null,
            normalizedEmailHmacSha256: participant.normalizedEmailHmacSha256,
            emailSource: participant.emailSource,
            emailConfidence: participant.emailConfidence,
            emailMatchEvidenceSha256: participant.emailMatchEvidenceSha256,
            matchedUserId: participant.matchedUserId,
            matchedMembershipId: participant.matchedMembershipId,
            firstSeenAt: now,
            lastSeenAt: now,
            providerRevision: input.transcript.providerRevision,
            piiRetentionExpiresAt: emailEncrypted
              ? new Date(now.getTime() + this.email.piiRetentionMs)
              : null,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing();
      }
      const participants = await tx
        .select({
          id: meetingCaptureParticipants.id,
          providerParticipantId: meetingCaptureParticipants.providerParticipantId,
        })
        .from(meetingCaptureParticipants)
        .where(
          and(
            eq(meetingCaptureParticipants.organizationId, input.claim.organizationId),
            eq(meetingCaptureParticipants.provider, 'recall'),
            eq(
              meetingCaptureParticipants.providerRecordingId,
              input.transcript.providerRecordingId,
            ),
            inArray(
              meetingCaptureParticipants.providerParticipantId,
              input.transcript.participants.map((participant) => participant.providerParticipantId),
            ),
          ),
        );
      const participantIds = new Map(
        participants.map((participant) => [participant.providerParticipantId, participant.id]),
      );
      if (participantIds.size !== input.transcript.participants.length) {
        throw new Error('Recall transcript participant projection is incomplete');
      }

      if (
        currentRevision &&
        currentRevision.id !== revisionId &&
        currentRevision.providerRevision >= input.transcript.providerRevision
      ) {
        throw new Error('Recall transcript canonical revision is stale');
      }
      if (currentRevision && currentRevision.id !== revisionId) {
        await tx
          .update(meetingCaptureTranscriptRevisions)
          .set({ status: 'SUPERSEDED', canonicalAt: null, supersededAt: now, updatedAt: now })
          .where(eq(meetingCaptureTranscriptRevisions.id, currentRevision.id));
      }
      await tx
        .update(meetingCaptureTranscriptRevisions)
        .set({ status: 'CANONICAL', canonicalAt: now, updatedAt: now })
        .where(eq(meetingCaptureTranscriptRevisions.id, revisionId));

      const projectionId = currentProjection?.id ?? createId();
      const projection = {
        fullText: projectedFullText,
        language: input.transcript.language,
        wordCount: input.transcript.segments.reduce(
          (total, segment) => total + segment.text.split(/\s+/u).filter(Boolean).length,
          0,
        ),
        source: 'RECALL_CANONICAL' as const,
        provider: 'recall',
        providerTranscriptId: input.transcript.providerTranscriptId,
        captureSessionId: input.claim.sessionId,
        captureAttemptId: input.claim.attemptId,
        providerRecordingId: input.transcript.providerRecordingId,
        captureTranscriptRevisionId: revisionId,
        captureContentSha256: projectedContentSha256,
        captureRevisionLinkState: 'CURRENT_CANONICAL' as const,
        provenance: {
          provider: 'recall',
          providerAttemptId: input.claim.providerAttemptId,
          providerArtifactId: input.claim.providerArtifactId,
          providerRecordingId: input.transcript.providerRecordingId,
          importedAt: now.toISOString(),
        },
        isCanonical: true,
        ingestedAt: now,
        processedAt: now,
        organizationId: input.claim.organizationId,
        meetingId: input.claim.meetingId,
        updatedAt: now,
      };
      if (currentProjection) {
        await tx.update(transcriptions).set(projection).where(eq(transcriptions.id, projectionId));
        await tx
          .delete(transcriptionSegments)
          .where(eq(transcriptionSegments.transcriptionId, projectionId));
        await tx
          .delete(meetingSearchChunks)
          .where(
            and(
              eq(meetingSearchChunks.organizationId, input.claim.organizationId),
              eq(meetingSearchChunks.meetingId, input.claim.meetingId),
            ),
          );
      } else {
        await tx.insert(transcriptions).values({ id: projectionId, ...projection, createdAt: now });
      }
      await tx.insert(transcriptionSegments).values(
        input.transcript.segments.map((segment, segmentIndex) => {
          const participantId = participantIds.get(segment.providerParticipantId);
          if (!participantId) throw new Error('Recall transcript segment participant is absent');
          const providerDisplayName = input.transcript.participants.find(
            (participant) => participant.providerParticipantId === segment.providerParticipantId,
          );
          return {
            id: createId(),
            text: segment.text,
            startTime: segment.startSeconds,
            endTime: segment.endSeconds,
            providerStartAt:
              segment.startEpochMs === undefined ? null : new Date(segment.startEpochMs),
            providerEndAt: segment.endEpochMs === undefined ? null : new Date(segment.endEpochMs),
            speakerLabel: providerDisplayName?.displayName,
            speakerDisplayName: resolveRecallSpeakerDisplayName(
              providerDisplayName,
              browserFallbackNames[segmentIndex],
            ),
            speakerId: participantId,
            providerParticipantId: segment.providerParticipantId,
            providerSegmentId: segment.providerUtteranceId,
            providerRevision: input.transcript.providerRevision,
            sequenceNumber: segment.sourceOrdinal,
            isFinal: true,
            confidence: segment.effectiveAttributionConfidence,
            transcriptionId: projectionId,
            organizationId: input.claim.organizationId,
            captureSessionId: input.claim.sessionId,
            captureAttemptId: input.claim.attemptId,
            providerRecordingId: input.transcript.providerRecordingId,
            captureTranscriptRevisionId: revisionId,
            providerCaptureParticipantId: participantId,
            effectiveCaptureParticipantId: participantId,
            lineageKeySha256: segment.lineageKeySha256,
            sourceOrdinal: segment.sourceOrdinal,
            speakerCluster: segment.speakerCluster,
            providerAttributionSource: segment.providerAttributionSource,
            providerAttributionConfidence: segment.providerAttributionConfidence,
            effectiveAttributionSource: segment.effectiveAttributionSource,
            effectiveAttributionConfidence: segment.effectiveAttributionConfidence,
            attributionVersion: segment.attributionVersion,
          };
        }),
      );
      const [processingMeeting] = await tx
        .update(meetings)
        .set({
          status: 'TRANSCRIPT_READY',
          activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`,
          actualStart: meeting.actualStart ?? session.startedAt ?? now,
          actualEnd: session.endedAt ?? now,
          updatedAt: now,
        })
        .where(
          and(
            eq(meetings.id, input.claim.meetingId),
            eq(meetings.organizationId, input.claim.organizationId),
            eq(meetings.captureOccurrenceId, session.occurrenceId),
          ),
        )
        .returning({ processingGeneration: meetings.activeProcessingGeneration });
      if (!processingMeeting) throw new Error('Meeting reindex generation CAS lost');
      await enqueueMeetingProcessingInTransaction(tx, {
        organizationId: input.claim.organizationId,
        meetingId: input.claim.meetingId,
        processingGeneration: processingMeeting.processingGeneration,
        reason: 'TRANSCRIPT_REINDEX',
        captureSessionId: input.claim.sessionId,
        transcriptRevisionId: revisionId,
        now,
      });
      await enqueueTranscriptReindexInTransaction(tx, {
        organizationId: input.claim.organizationId,
        sessionId: input.claim.sessionId,
        meetingId: input.claim.meetingId,
        revisionId,
        now,
      });
    });
  }

  async emitReindex(input: {
    organizationId: string;
    meetingId: string;
    sessionId: string;
    attemptId: string;
  }): Promise<void> {
    // PersistCanonical already enqueued the unique opaque outbox event in its
    // canonical transaction. Keep this interface seam inert for compatibility;
    // no inline reindex may race or survive a rolled-back promotion.
    void input;
  }

  private async resolveUnknownBrowserSpeakers(input: {
    claim: ClaimedTranscriptIngestionJob;
    transcript: ParsedRecallFinalTranscript;
  }): Promise<Array<string | null>> {
    if (!this.browserSpeakerAttribution) {
      return input.transcript.segments.map(() => null);
    }
    const [[meeting], [session]] = await Promise.all([
      this.drizzle.db
        .select({ actualStart: meetings.actualStart })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.claim.meetingId),
            eq(meetings.organizationId, input.claim.organizationId),
          ),
        )
        .limit(1),
      this.drizzle.db
        .select({ startedAt: meetingCaptureSessions.startedAt })
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, input.claim.sessionId),
            eq(meetingCaptureSessions.organizationId, input.claim.organizationId),
          ),
        )
        .limit(1),
    ]);
    const captureStartedAt = session?.startedAt ?? meeting?.actualStart;
    if (!captureStartedAt) {
      return input.transcript.segments.map(() => null);
    }
    const participantById = new Map(
      input.transcript.participants.map((participant) => [
        participant.providerParticipantId,
        participant,
      ]),
    );
    return Promise.all(
      input.transcript.segments.map(async (segment) => {
        const participant = participantById.get(segment.providerParticipantId);
        if (participant?.displayName?.trim() && !participant.isUnknown) return null;
        const epoch = recallSegmentEpochSeconds(segment, captureStartedAt);
        return (
          this.browserSpeakerAttribution?.resolveDisplayName({
            meetingId: input.claim.meetingId,
            startTime: epoch.start,
            endTime: epoch.end,
            source: 'system',
          }) ?? null
        );
      }),
    );
  }

  private buildProjectedFullText(
    transcript: ParsedRecallFinalTranscript,
    browserFallbackNames: Array<string | null>,
  ): string {
    const participantById = new Map(
      transcript.participants.map((participant) => [
        participant.providerParticipantId,
        participant,
      ]),
    );
    return transcript.segments
      .map((segment, index) => {
        const seconds = Math.max(0, Math.floor(segment.startSeconds));
        const timestamp = [
          Math.floor(seconds / 3600),
          Math.floor((seconds % 3600) / 60),
          seconds % 60,
        ]
          .map((part) => part.toString().padStart(2, '0'))
          .join(':');
        const speaker =
          resolveRecallSpeakerDisplayName(
            participantById.get(segment.providerParticipantId),
            browserFallbackNames[index],
          ) ?? 'Unknown';
        return `[${timestamp}] ${speaker}: ${segment.text}`;
      })
      .join('\n');
  }
}
