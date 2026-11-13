import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { RedisService } from '../redis';
import { DrizzleService } from '../database';
import { transcriptions } from '../database/schema/transcriptions';
import {
  TRANSCRIPT_KEYS,
  TRANSCRIPT_TTL,
  type TranscriptChunk,
  type TranscriptMetadata,
  type StoredTranscriptChunk,
} from './transcript-store.types';

@Injectable()
export class TranscriptStoreService {
  private readonly logger = new Logger(TranscriptStoreService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly drizzle: DrizzleService,
  ) {}

  isAvailable(): boolean {
    return this.redis.isAvailable();
  }

  /**
   * Append a transcript chunk as formatted text
   * Only call this for final chunks from Deepgram
   */
  async appendChunk(chunk: TranscriptChunk): Promise<void> {
    if (!chunk.isFinal) {
      return;
    }

    const textKey = TRANSCRIPT_KEYS.text(chunk.meetingId);
    const metaKey = TRANSCRIPT_KEYS.meta(chunk.meetingId);
    const chunksKey = TRANSCRIPT_KEYS.chunks(chunk.meetingId);

    const speaker = chunk.speakerDisplayName?.trim() || this.formatSpeaker(chunk.speaker);
    const time = this.formatTimestamp(chunk.timestamp);
    const line = `[${time}] ${speaker}: ${chunk.text}\n`;

    await this.redis.append(textKey, line);
    await this.redis.expire(textKey, TRANSCRIPT_TTL);
    await this.redis.lpushJSON<StoredTranscriptChunk>(chunksKey, {
      text: chunk.text,
      speaker: chunk.speaker,
      speakerDisplayName: chunk.speakerDisplayName,
      startTime: chunk.startTime ?? 0,
      endTime: chunk.endTime ?? chunk.startTime ?? 0,
      confidence: chunk.confidence,
      source: chunk.source,
      timestamp: chunk.timestamp,
      provider: chunk.provider,
      model: chunk.model,
      providerModel: chunk.providerModel,
      language: chunk.language,
    });
    await this.redis.expire(chunksKey, TRANSCRIPT_TTL);

    // Update metadata
    const now = Date.now();
    await this.redis.hset(metaKey, 'lastUpdatedAt', now.toString());
    await this.redis.hset(metaKey, 'meetingId', chunk.meetingId);
    if (chunk.providerModel) {
      await this.redis.hset(metaKey, 'providerModel', chunk.providerModel);
    }
    if (chunk.provider) {
      await this.redis.hset(metaKey, 'provider', chunk.provider);
    }
    if (chunk.model) {
      await this.redis.hset(metaKey, 'model', chunk.model);
    }
    if (chunk.language) {
      await this.redis.hset(metaKey, 'detectedLanguage', chunk.language);
    }

    const exists = await this.redis.hget(metaKey, 'startedAt');
    if (!exists) {
      await this.redis.hset(metaKey, 'startedAt', now.toString());
      await this.redis.hset(metaKey, 'chunkCount', '0');
    }

    await this.redis.hincrby(metaKey, 'chunkCount', 1);
    await this.redis.expire(metaKey, TRANSCRIPT_TTL);

    this.logger.debug(`Stored chunk for meeting ${chunk.meetingId}`);
  }

  /**
   * Get full transcript text (with timestamps)
   * Checks Redis first (live meetings), then falls back to database (processed meetings)
   */
  async getTranscript(meetingId: string): Promise<string | null> {
    const cached = await this.getRedisTranscript(meetingId);
    if (cached) {
      return cached;
    }

    // Fallback: check database (processed meetings)
    const result = await this.drizzle.db
      .select({ fullText: transcriptions.fullText })
      .from(transcriptions)
      .where(eq(transcriptions.meetingId, meetingId))
      .limit(1);

    return result[0]?.fullText ?? null;
  }

  /**
   * Read only the active Redis transcript snapshot.
   */
  async getRedisTranscript(meetingId: string): Promise<string | null> {
    return this.redis.get(TRANSCRIPT_KEYS.text(meetingId));
  }

  /**
   * Get transcript for AI consumption (timestamps stripped)
   */
  async getTranscriptForAi(meetingId: string): Promise<string | null> {
    const transcript = await this.getTranscript(meetingId);
    if (!transcript) {
      return null;
    }
    return this.stripTimestamps(transcript);
  }

  /**
   * Strip timestamps from transcript text
   * Converts "[HH:MM:SS] Speaker: message" to "Speaker: message"
   */
  private stripTimestamps(text: string): string {
    return text.replace(/^\[[\d:]+\]\s*/gm, '');
  }

  /**
   * Check if transcript exists for a meeting
   * Checks Redis first (live meetings), then falls back to database (processed meetings)
   */
  async hasTranscript(meetingId: string): Promise<boolean> {
    // Check Redis first
    const textKey = TRANSCRIPT_KEYS.text(meetingId);
    const inRedis = await this.redis.exists(textKey);
    if (inRedis) {
      return true;
    }

    // Check database
    const result = await this.drizzle.db
      .select({ id: transcriptions.id })
      .from(transcriptions)
      .where(eq(transcriptions.meetingId, meetingId))
      .limit(1);

    return result.length > 0;
  }

  /**
   * Get transcript metadata
   */
  /**
   * Hands out the next meeting-room voice number for a meeting. Shared through
   * Redis so a reconnect to another instance never reuses an earlier voice's
   * label. Returns null when Redis can't answer.
   */
  async nextRoomSpeakerIndex(meetingId: string): Promise<number | null> {
    if (!this.redis.isAvailable()) return null;
    try {
      const key = TRANSCRIPT_KEYS.roomSpeakerCount(meetingId);
      const count = await this.redis.incr(key);
      await this.redis.expire(key, TRANSCRIPT_TTL);
      return count - 1;
    } catch (error) {
      this.logger.warn(
        `Room speaker counter unavailable for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  async getMetadata(meetingId: string): Promise<TranscriptMetadata | null> {
    const metaKey = TRANSCRIPT_KEYS.meta(meetingId);
    const data = await this.redis.hgetall(metaKey);

    if (!data || !data.meetingId) {
      return null;
    }

    return {
      meetingId: data.meetingId,
      startedAt: parseInt(data.startedAt, 10),
      lastUpdatedAt: parseInt(data.lastUpdatedAt, 10),
      chunkCount: parseInt(data.chunkCount, 10),
      provider:
        data.provider === 'deepgram' || data.provider === 'soniox' || data.provider === 'xai'
          ? data.provider
          : undefined,
      model: data.model || undefined,
      providerModel: data.providerModel || undefined,
      detectedLanguage: data.detectedLanguage || undefined,
    };
  }

  async getStructuredChunks(meetingId: string): Promise<StoredTranscriptChunk[]> {
    const chunksKey = TRANSCRIPT_KEYS.chunks(meetingId);
    const chunks = await this.redis.lrangeJSON<StoredTranscriptChunk>(chunksKey, 0, -1);
    return chunks.reverse();
  }

  /**
   * Clear only the exact Redis transcript snapshot that was persisted.
   */
  async clearTranscript(meetingId: string, expectedTranscript: string): Promise<boolean> {
    const textKey = TRANSCRIPT_KEYS.text(meetingId);
    const metaKey = TRANSCRIPT_KEYS.meta(meetingId);
    const chunksKey = TRANSCRIPT_KEYS.chunks(meetingId);

    const cleared = await this.redis.deleteKeysIfStringValue(textKey, expectedTranscript, [
      metaKey,
      chunksKey,
    ]);
    if (cleared) {
      this.logger.debug(`Cleared transcript for meeting ${meetingId}`);
    } else {
      this.logger.warn(`Preserved changed Redis transcript for meeting ${meetingId}`);
    }
    return cleared;
  }

  private formatSpeaker(speaker: string): string {
    if (speaker === 'me') {
      return 'You';
    }
    if (speaker === 'unknown') {
      return 'Unknown';
    }
    if (speaker === 'room') {
      return 'Room';
    }
    // Handle diarized speakers: them-0, them-1, etc.
    if (speaker.startsWith('them-')) {
      const num = parseInt(speaker.replace('them-', ''), 10);
      return `Speaker ${num + 1}`;
    }
    return 'Unknown';
  }

  private formatTimestamp(unixMs: number): string {
    const date = new Date(unixMs);
    return date.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }
}
