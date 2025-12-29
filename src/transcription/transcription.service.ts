import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import {
  DrizzleService,
  audioChunks,
  meetings,
  transcriptions,
  transcriptionSegments,
} from '../database';
import { WhisperService } from './whisper.service';
import { AudioStorageService } from '../audio/audio-storage.service';
import type { TranscriptionResult } from './transcription.types';

@Injectable()
export class TranscriptionService {
  private readonly logger = new Logger(TranscriptionService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly whisper: WhisperService,
    private readonly audioStorage: AudioStorageService,
  ) {}

  async processMeeting(
    meetingId: string,
    organizationId: string,
  ): Promise<TranscriptionResult> {
    this.logger.log(`Processing transcription for meeting ${meetingId}`);

    // Verify meeting exists and belongs to org
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new NotFoundException('Meeting not found');
    }

    // Get all audio chunks
    const chunks = await this.drizzle.db
      .select()
      .from(audioChunks)
      .where(eq(audioChunks.meetingId, meetingId))
      .orderBy(audioChunks.sequenceNumber);

    if (chunks.length === 0) {
      this.logger.warn(`No audio chunks found for meeting ${meetingId}`);
      // Create empty transcription
      const [transcription] = await this.drizzle.db
        .insert(transcriptions)
        .values({
          meetingId,
          fullText: '',
          language: 'en',
          wordCount: 0,
          processedAt: new Date(),
          modelUsed: 'none',
        })
        .returning();

      return {
        id: transcription.id,
        meetingId,
        fullText: '',
        language: 'en',
        confidence: null,
        wordCount: 0,
        durationSeconds: null,
        segments: [],
      };
    }

    // Download and combine audio chunks
    const audioBuffers: Buffer[] = [];
    for (const chunk of chunks) {
      const buffer = await this.audioStorage.downloadChunk(chunk.storageUrl);
      audioBuffers.push(buffer);
    }

    const combinedAudio = Buffer.concat(audioBuffers);

    // Transcribe with Whisper
    const whisperResult = await this.whisper.transcribe(combinedAudio);

    // Save transcription
    const [transcription] = await this.drizzle.db
      .insert(transcriptions)
      .values({
        meetingId,
        fullText: whisperResult.text,
        language: whisperResult.language,
        confidence: whisperResult.confidence,
        wordCount: whisperResult.text.split(/\s+/).length,
        durationSeconds: whisperResult.duration,
        processedAt: new Date(),
        modelUsed: 'whisper-1',
      })
      .returning();

    // Save segments if available
    if (whisperResult.segments.length > 0) {
      await this.drizzle.db.insert(transcriptionSegments).values(
        whisperResult.segments.map((seg) => ({
          transcriptionId: transcription.id,
          text: seg.text,
          startTime: seg.start,
          endTime: seg.end,
          confidence: seg.confidence,
        })),
      );
    }

    this.logger.log(
      `Transcription completed for meeting ${meetingId}: ${whisperResult.text.length} chars`,
    );

    return {
      id: transcription.id,
      meetingId,
      fullText: whisperResult.text,
      language: whisperResult.language,
      confidence: whisperResult.confidence,
      wordCount: whisperResult.text.split(/\s+/).length,
      durationSeconds: whisperResult.duration,
      segments: whisperResult.segments.map((seg) => ({
        text: seg.text,
        startTime: seg.start,
        endTime: seg.end,
        confidence: seg.confidence,
      })),
    };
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
      .where(
        eq(transcriptionSegments.transcriptionId, result.transcription.id),
      );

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
        confidence: seg.confidence || undefined,
      })),
    };
  }
}
