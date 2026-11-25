import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import {
  DrizzleService,
  meetingParticipants,
  meetings,
  transcriptions,
  transcriptionSegments,
} from '../database';
import { TranscriptStoreService } from '../transcript-store';
import type { TranscriptionResult } from './transcription.types';
import { resolveSpeakerUserId } from './speaker-attribution.util';
import { SpeakerNamingService } from './speaker-naming.service';
import { RoomSpeakerRelabelService } from './room-speaker-relabel.service';
import { LiveSpeakerNamingService } from './live-speaker-naming.service';
import { applySpeakerNames, unnamedRemoteLabels } from './speaker-naming.util';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import {
  BROWSER_SPEAKER_ATTRIBUTION,
  type BrowserSpeakerAttribution,
} from '../speaker-attribution/browser-speaker-attribution.types';
import { ScreenSpeakerAttributionService } from '../speaker-attribution/screen-speaker-attribution.service';
import {
  type MeetingProcessingGenerationFence,
  SupersededMeetingProcessingError,
} from '../inngest/meeting-processing-generation';

export class TranscriptSnapshotChangedError extends Error {
  readonly retryable = true;

  constructor() {
    super('Redis transcript snapshot changed during persistence');
    this.name = 'TranscriptSnapshotChangedError';
  }
}

@Injectable()
export class TranscriptionService {
  private readonly logger = new Logger(TranscriptionService.name);
  private readonly emptyTranscriptRetryAttempts = 4;
  private readonly emptyTranscriptRetryDelayMs = 750;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly transcriptStore: TranscriptStoreService,
    @Optional()
    @Inject(BROWSER_SPEAKER_ATTRIBUTION)
    private readonly browserSpeakerAttribution?: BrowserSpeakerAttribution,
    @Optional()
    private readonly speakerNaming?: SpeakerNamingService,
    @Optional()
    private readonly roomSpeakerRelabel?: RoomSpeakerRelabelService,
    @Optional()
    private readonly liveSpeakerNaming?: LiveSpeakerNamingService,
    @Optional()
    private readonly screenSpeakers?: ScreenSpeakerAttributionService,
  ) {}

  async processMeeting(
    meetingId: string,
    organizationId: string,
    fence: MeetingProcessingGenerationFence,
  ): Promise<TranscriptionResult> {
    if (fence.meetingId !== meetingId || fence.organizationId !== organizationId) {
      throw new SupersededMeetingProcessingError();
    }
    this.logger.log(`Processing transcription for meeting ${meetingId}`);

    // Read only Redis here so an existing database row remains distinguishable.
    const rawTranscript = await this.getTranscriptWithEmptyRetry(meetingId);

    if (!rawTranscript || rawTranscript.trim().length === 0) {
      const existing = await this.findExistingTranscriptionForGeneration(fence);
      if (existing) {
        await this.roomSpeakerRelabel?.cleanup(meetingId);
        return existing;
      }

      this.logger.warn(`No transcript found in Redis for meeting ${meetingId}`);
      const { transcription } = await this.persistTranscriptionForGeneration(fence, {
        transcription: {
          organizationId,
          meetingId,
          fullText: '',
          language: 'en',
          wordCount: 0,
          processedAt: new Date(),
          modelUsed: 'none',
        },
        chunks: [],
      });
      await this.roomSpeakerRelabel?.cleanup(meetingId);

      return {
        id: transcription.id,
        meetingId,
        fullText: transcription.fullText,
        language: transcription.language || 'en',
        confidence: transcription.confidence,
        wordCount: transcription.wordCount || 0,
        durationSeconds: transcription.durationSeconds,
        segments: [],
      };
    }

    const structuredChunks = await this.transcriptStore.getStructuredChunks(meetingId);
    const metadata = await this.transcriptStore.getMetadata(meetingId);
    if ((await this.transcriptStore.getRedisTranscript(meetingId)) !== rawTranscript) {
      throw new TranscriptSnapshotChangedError();
    }

    const speakerChunks = await this.relabelRoomSpeakers(meetingId, structuredChunks);
    const browserAttributedChunks = await Promise.all(
      speakerChunks.map(async (chunk) => ({
        ...chunk,
        speakerDisplayName:
          (await this.browserSpeakerAttribution?.resolveDisplayName({
            meetingId,
            startTime: chunk.startTime,
            endTime: chunk.endTime,
            source: chunk.source ?? 'system',
            providerDisplayName: chunk.speakerDisplayName,
          })) ?? chunk.speakerDisplayName,
      })),
    );
    const finalNames = this.speakerNaming
      ? await this.speakerNaming.nameSpeakers(meetingId, organizationId, browserAttributedChunks)
      : new Map<string, string>();
    // Relabeling renumbers voices, so live names (keyed by live labels) only apply without it.
    const speakerNames =
      speakerChunks === structuredChunks
        ? await this.withLiveSpeakerNames(meetingId, browserAttributedChunks, finalNames)
        : finalNames;
    const attributedChunks = await this.withScreenSpeakerNames(
      meetingId,
      applySpeakerNames(browserAttributedChunks, speakerNames),
    );
    const finalTranscript = attributedChunks.some((chunk) => chunk.speakerDisplayName)
      ? this.buildAttributedTranscript(attributedChunks)
      : rawTranscript;

    const wordCount = (
      attributedChunks.length > 0
        ? attributedChunks.map((chunk) => chunk.text).join(' ')
        : rawTranscript
            .split('\n')
            .map((line) => {
              const separator = line.indexOf(': ');
              return separator >= 0 ? line.slice(separator + 2) : '';
            })
            .join(' ')
    )
      .split(/\s+/)
      .filter((word) => word.length > 0).length;

    // Calculate duration if we have metadata
    let durationSeconds: number | null = null;
    if (metadata?.startedAt && metadata?.lastUpdatedAt) {
      durationSeconds = Math.round((metadata.lastUpdatedAt - metadata.startedAt) / 1000);
    }

    // Save original transcript to database
    const detectedLanguage = this.getDominantLanguage(structuredChunks);
    const modelUsed =
      metadata?.providerModel ??
      structuredChunks.find((chunk) => chunk.providerModel)?.providerModel ??
      'deepgram-nova-3';
    const { transcription, shouldClearRedis } = await this.persistTranscriptionForGeneration(fence, {
      transcription: {
        organizationId,
        meetingId,
        fullText: finalTranscript,
        language: detectedLanguage ?? metadata?.detectedLanguage ?? 'en',
        wordCount,
        durationSeconds,
        processedAt: new Date(),
        modelUsed,
      },
      chunks: attributedChunks,
    });

    if (shouldClearRedis) {
      await this.clearPersistedTranscriptForGeneration(fence, transcription, rawTranscript);
    }
    await this.roomSpeakerRelabel?.cleanup(meetingId);

    this.logger.log(
      `Transcription saved for meeting ${meetingId}: ${wordCount} words, ${rawTranscript.length} chars`,
    );

    // TODO: Add AI processing steps:
    // 1. Clean transcript with AI (remove filler words, fix grammar)
    // 2. Generate vector embeddings for semantic search
    // 3. Generate summary/brief

    return {
      id: transcription.id,
      meetingId,
      fullText: transcription.fullText,
      language: transcription.language || 'en',
      confidence: transcription.confidence,
      wordCount: transcription.wordCount ?? wordCount,
      durationSeconds: transcription.durationSeconds,
      segments: [],
    };
  }

  /**
   * Remote voices the desktop app saw named on screen take those names over
   * any given automatically before. Any failure keeps the names they had.
   */
  private async withScreenSpeakerNames(
    meetingId: string,
    chunks: StoredTranscriptChunk[],
  ): Promise<StoredTranscriptChunk[]> {
    if (!this.screenSpeakers) return chunks;
    try {
      return await this.screenSpeakers.finalizeChunks(meetingId, chunks);
    } catch (error) {
      this.logger.warn(
        `Screen speaker pass failed for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return chunks;
    }
  }

  /**
   * Room voices named during the meeting keep their live name when the
   * end-of-meeting pass leaves them unnamed (it can miss, or time out). A name
   * the end-of-meeting pass gave wins, and no name is used twice.
   */
  private async withLiveSpeakerNames(
    meetingId: string,
    chunks: StoredTranscriptChunk[],
    names: Map<string, string>,
  ): Promise<Map<string, string>> {
    if (!this.liveSpeakerNaming) return names;
    const live = await this.liveSpeakerNaming.getNames(meetingId).catch(() => ({}));
    const unnamed = new Set(unnamedRemoteLabels(chunks));
    const used = new Set([...names.values()].map((name) => name.toLocaleLowerCase()));
    const merged = new Map(names);
    for (const [label, name] of Object.entries(live)) {
      const key = name.trim().toLocaleLowerCase();
      if (!key || merged.has(label) || !unnamed.has(label) || used.has(key)) continue;
      merged.set(label, name.trim());
      used.add(key);
    }
    if (merged.size > names.size) {
      this.logger.log(
        `Kept ${merged.size - names.size} live speaker name(s) for meeting ${meetingId}`,
      );
    }
    return merged;
  }

  /**
   * Meeting-room recordings get their speakers separated again from the whole
   * stored audio. Any failure keeps the live labels.
   */
  private async relabelRoomSpeakers(
    meetingId: string,
    chunks: StoredTranscriptChunk[],
  ): Promise<StoredTranscriptChunk[]> {
    if (!this.roomSpeakerRelabel?.isEnabled()) return chunks;
    if (chunks.some((chunk) => chunk.provider === 'xai')) return chunks;
    const [meeting] = await this.drizzle.db
      .select({ mode: meetings.mode })
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);
    if (meeting?.mode !== 'MEETING_ROOM') return chunks;
    return this.roomSpeakerRelabel.relabel(meetingId, chunks);
  }

  private async persistTranscriptionForGeneration(
    fence: MeetingProcessingGenerationFence,
    input: {
      transcription: typeof transcriptions.$inferInsert;
      chunks: StoredTranscriptChunk[];
    },
  ): Promise<{
    transcription: typeof transcriptions.$inferSelect;
    shouldClearRedis: boolean;
  }> {
    return this.drizzle.db.transaction(async (tx) => {
      const [meeting] = await tx
        .select()
        .from(meetings)
        .where(
          and(
            eq(meetings.id, fence.meetingId),
            eq(meetings.organizationId, fence.organizationId),
            eq(meetings.activeProcessingGeneration, fence.processingGeneration),
            eq(meetings.status, 'PROCESSING'),
          ),
        )
        .limit(1)
        .for('update');
      if (!meeting) throw new SupersededMeetingProcessingError();

      const [inserted] = await tx
        .insert(transcriptions)
        .values(input.transcription)
        .onConflictDoNothing({
          target: [transcriptions.organizationId, transcriptions.meetingId],
        })
        .returning();
      let [transcription] = inserted
        ? [inserted]
        : await tx
            .select()
            .from(transcriptions)
            .where(
              and(
                eq(transcriptions.meetingId, fence.meetingId),
                eq(transcriptions.organizationId, fence.organizationId),
              ),
            )
            .limit(1)
            .for('update');
      if (!transcription) {
        throw new Error('Transcription persistence conflict did not resolve');
      }
      if (!inserted && transcription.source === 'RECALL_CANONICAL') {
        return { transcription, shouldClearRedis: false };
      }

      const existingSegments = inserted
        ? []
        : await tx
            .select()
            .from(transcriptionSegments)
            .where(eq(transcriptionSegments.transcriptionId, transcription.id))
            .orderBy(transcriptionSegments.startTime, transcriptionSegments.id)
            .for('update');
      const replaceLegacySnapshot =
        !inserted &&
        (!this.matchesTranscriptionInput(transcription, input.transcription) ||
          !this.matchesStoredChunks(existingSegments, input.chunks));

      if (replaceLegacySnapshot) {
        if (transcription.source !== 'LEGACY') {
          throw new Error('Existing non-legacy transcription does not match the active snapshot');
        }
        const replacement = {
          fullText: input.transcription.fullText,
          language: input.transcription.language ?? 'en',
          confidence: input.transcription.confidence ?? null,
          wordCount: input.transcription.wordCount ?? null,
          durationSeconds: input.transcription.durationSeconds ?? null,
          modelUsed: input.transcription.modelUsed ?? null,
          processedAt: input.transcription.processedAt,
          updatedAt: new Date(),
        };
        await tx
          .update(transcriptions)
          .set(replacement)
          .where(
            and(
              eq(transcriptions.id, transcription.id),
              eq(transcriptions.organizationId, fence.organizationId),
              eq(transcriptions.meetingId, fence.meetingId),
              eq(transcriptions.source, 'LEGACY'),
            ),
          );
        await tx
          .delete(transcriptionSegments)
          .where(eq(transcriptionSegments.transcriptionId, transcription.id));
        transcription = { ...transcription, ...replacement };
      }

      if ((inserted || replaceLegacySnapshot) && input.chunks.length > 0) {
        const participants = await tx
          .select({ matchedUserId: meetingParticipants.matchedUserId })
          .from(meetingParticipants)
          .where(eq(meetingParticipants.meetingId, fence.meetingId));
        await tx.insert(transcriptionSegments).values(
          input.chunks.map((chunk, index) => ({
            transcriptionId: transcription.id,
            sequenceNumber: index,
            text: chunk.text,
            startTime: chunk.startTime,
            endTime: chunk.endTime,
            speakerLabel: chunk.speaker,
            speakerDisplayName: chunk.speakerDisplayName ?? null,
            speakerId:
              resolveSpeakerUserId(chunk.speaker, {
                createdBy: meeting.createdBy ?? null,
                participants,
              }) ?? null,
            confidence: chunk.confidence ?? null,
          })),
        );
      }

      return {
        transcription,
        shouldClearRedis: true,
      };
    });
  }

  private async clearPersistedTranscriptForGeneration(
    fence: MeetingProcessingGenerationFence,
    transcription: typeof transcriptions.$inferSelect,
    rawTranscript: string,
  ): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      const [meeting] = await tx
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, fence.meetingId),
            eq(meetings.organizationId, fence.organizationId),
            eq(meetings.activeProcessingGeneration, fence.processingGeneration),
            eq(meetings.status, 'PROCESSING'),
          ),
        )
        .limit(1)
        .for('update');
      if (!meeting) throw new SupersededMeetingProcessingError();

      const [guardedTranscription] = await tx
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(
          and(
            eq(transcriptions.id, transcription.id),
            eq(transcriptions.organizationId, fence.organizationId),
            eq(transcriptions.meetingId, fence.meetingId),
          ),
        )
        .limit(1)
        .for('update');
      if (!guardedTranscription) throw new SupersededMeetingProcessingError();
    });

    const cleared = await this.transcriptStore.clearTranscript(fence.meetingId, rawTranscript);
    if (!cleared) {
      throw new TranscriptSnapshotChangedError();
    }
  }

  private async findExistingTranscriptionForGeneration(
    fence: MeetingProcessingGenerationFence,
  ): Promise<TranscriptionResult | null> {
    return this.drizzle.db.transaction(async (tx) => {
      const [meeting] = await tx
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, fence.meetingId),
            eq(meetings.organizationId, fence.organizationId),
            eq(meetings.activeProcessingGeneration, fence.processingGeneration),
            eq(meetings.status, 'PROCESSING'),
          ),
        )
        .limit(1)
        .for('update');
      if (!meeting) throw new SupersededMeetingProcessingError();

      const [transcription] = await tx
        .select()
        .from(transcriptions)
        .where(
          and(
            eq(transcriptions.meetingId, fence.meetingId),
            eq(transcriptions.organizationId, fence.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!transcription) return null;

      const segments = await tx
        .select()
        .from(transcriptionSegments)
        .where(eq(transcriptionSegments.transcriptionId, transcription.id))
        .orderBy(transcriptionSegments.startTime, transcriptionSegments.id)
        .for('update');
      return this.toTranscriptionResult(transcription, segments);
    });
  }

  private toTranscriptionResult(
    transcription: typeof transcriptions.$inferSelect,
    segments: Array<typeof transcriptionSegments.$inferSelect>,
  ): TranscriptionResult {
    return {
      id: transcription.id,
      meetingId: transcription.meetingId,
      fullText: transcription.fullText,
      language: transcription.language || 'en',
      confidence: transcription.confidence,
      wordCount: transcription.wordCount || 0,
      durationSeconds: transcription.durationSeconds,
      segments: segments.map((segment) => ({
        text: segment.text,
        startTime: segment.startTime,
        endTime: segment.endTime,
        speakerLabel: segment.speakerLabel ?? undefined,
        speakerId: segment.speakerId ?? undefined,
        speakerDisplayName: segment.speakerDisplayName ?? undefined,
        confidence: segment.confidence ?? undefined,
      })),
    };
  }

  private matchesTranscriptionInput(
    transcription: typeof transcriptions.$inferSelect,
    input: typeof transcriptions.$inferInsert,
  ): boolean {
    return (
      transcription.organizationId === input.organizationId &&
      transcription.meetingId === input.meetingId &&
      transcription.fullText === input.fullText &&
      transcription.language === (input.language ?? 'en') &&
      transcription.wordCount === (input.wordCount ?? null) &&
      transcription.durationSeconds === (input.durationSeconds ?? null) &&
      transcription.modelUsed === (input.modelUsed ?? null)
    );
  }

  private matchesStoredChunks(
    segments: Array<typeof transcriptionSegments.$inferSelect>,
    chunks: StoredTranscriptChunk[],
  ): boolean {
    if (segments.length !== chunks.length) return false;
    return segments.every((segment, index) => {
      const chunk = chunks[index];
      return (
        chunk !== undefined &&
        segment.text === chunk.text &&
        segment.startTime === chunk.startTime &&
        segment.endTime === chunk.endTime &&
        segment.speakerLabel === chunk.speaker &&
        segment.speakerDisplayName === (chunk.speakerDisplayName ?? null) &&
        segment.confidence === (chunk.confidence ?? null)
      );
    });
  }

  private getDominantLanguage(chunks: StoredTranscriptChunk[]): string | undefined {
    const totals = new Map<string, number>();
    for (const chunk of chunks) {
      const language = chunk.language?.trim();
      if (!language) continue;
      const weight = Math.max(1, chunk.text.trim().split(/\s+/u).length);
      totals.set(language, (totals.get(language) ?? 0) + weight);
    }
    let dominant: string | undefined;
    let highestWeight = 0;
    for (const [language, weight] of totals) {
      if (weight > highestWeight) {
        dominant = language;
        highestWeight = weight;
      }
    }
    return dominant;
  }

  private async getTranscriptWithEmptyRetry(meetingId: string): Promise<string | null> {
    for (let attempt = 0; attempt <= this.emptyTranscriptRetryAttempts; attempt++) {
      const transcript = await this.transcriptStore.getRedisTranscript(meetingId);
      if (transcript?.trim()) {
        if (attempt > 0) {
          this.logger.log(
            `Transcript found for meeting ${meetingId} after ${attempt} empty Redis retry attempt(s)`,
          );
        }
        return transcript;
      }

      if (attempt === this.emptyTranscriptRetryAttempts) {
        return transcript;
      }

      this.logger.warn(
        `Transcript empty for meeting ${meetingId}; retrying Redis read (${attempt + 1}/${this.emptyTranscriptRetryAttempts})`,
      );
      await this.delay(this.emptyTranscriptRetryDelayMs);
    }

    return null;
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async getTranscription(
    meetingId: string,
    organizationId: string,
  ): Promise<TranscriptionResult | null> {
    const [result] = await this.drizzle.db
      .select({
        transcription: transcriptions,
        meetingOrgId: meetings.organizationId,
      })
      .from(transcriptions)
      .innerJoin(meetings, eq(transcriptions.meetingId, meetings.id))
      .where(eq(transcriptions.meetingId, meetingId))
      .limit(1);

    if (!result) {
      return null;
    }

    if (result.meetingOrgId !== organizationId) {
      return null;
    }

    const segments = await this.drizzle.db
      .select()
      .from(transcriptionSegments)
      .where(eq(transcriptionSegments.transcriptionId, result.transcription.id))
      // start_time is a float4 holding epoch seconds (about 2 minutes of precision),
      // so the order lines were heard in comes from sequence_number.
      .orderBy(asc(transcriptionSegments.sequenceNumber), asc(transcriptionSegments.startTime));

    return {
      id: result.transcription.id,
      meetingId,
      fullText: result.transcription.fullText,
      language: result.transcription.language || 'en',
      confidence: result.transcription.confidence,
      wordCount: result.transcription.wordCount || 0,
      durationSeconds: result.transcription.durationSeconds,
      segments: segments.map((seg) => ({
        text: seg.text,
        startTime: seg.startTime,
        endTime: seg.endTime,
        speakerLabel: seg.speakerLabel || undefined,
        speakerId: seg.speakerId || undefined,
        speakerDisplayName: seg.speakerDisplayName || undefined,
        confidence: seg.confidence || undefined,
      })),
    };
  }

  private buildAttributedTranscript(chunks: StoredTranscriptChunk[]): string {
    return chunks
      .map((chunk) => {
        const speaker =
          chunk.speakerDisplayName ??
          (chunk.speaker === 'me'
            ? 'You'
            : chunk.speaker === 'room'
              ? 'Room'
              : chunk.speaker === 'unknown'
                ? 'Unknown'
                : `Speaker ${Number.parseInt(chunk.speaker.replace('them-', ''), 10) + 1}`);
        const time = new Date(chunk.timestamp).toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        });
        return `[${time}] ${speaker}: ${chunk.text}`;
      })
      .join('\n')
      .concat('\n');
  }
}
