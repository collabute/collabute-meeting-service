import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis';
import {
  TRANSCRIPT_KEYS,
  TRANSCRIPT_TTL,
  type TranscriptChunk,
  type TranscriptMetadata,
} from './transcript-store.types';

@Injectable()
export class TranscriptStoreService {
  private readonly logger = new Logger(TranscriptStoreService.name);

  constructor(private readonly redis: RedisService) {}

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

    const speaker = this.formatSpeaker(chunk.speaker);
    const time = this.formatTimestamp(chunk.timestamp);
    const line = `[${time}] ${speaker}: ${chunk.text}\n`;

    await this.redis.append(textKey, line);
    await this.redis.expire(textKey, TRANSCRIPT_TTL);

    // Update metadata
    const now = Date.now();
    await this.redis.hset(metaKey, 'lastUpdatedAt', now.toString());
    await this.redis.hset(metaKey, 'meetingId', chunk.meetingId);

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
   * Get full transcript text for AI consumption
   */
  async getTranscript(meetingId: string): Promise<string | null> {
    const textKey = TRANSCRIPT_KEYS.text(meetingId);
    return this.redis.get(textKey);
  }

  /**
   * Check if transcript exists for a meeting
   */
  async hasTranscript(meetingId: string): Promise<boolean> {
    const textKey = TRANSCRIPT_KEYS.text(meetingId);
    return this.redis.exists(textKey);
  }

  /**
   * Get transcript metadata
   */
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
    };
  }

  /**
   * Clear transcript for a meeting
   */
  async clearTranscript(meetingId: string): Promise<void> {
    const textKey = TRANSCRIPT_KEYS.text(meetingId);
    const metaKey = TRANSCRIPT_KEYS.meta(meetingId);

    await this.redis.del(textKey);
    await this.redis.del(metaKey);

    this.logger.debug(`Cleared transcript for meeting ${meetingId}`);
  }

  private formatSpeaker(speaker: string): string {
    if (speaker === 'me') {
      return 'You';
    }
    if (speaker === 'unknown') {
      return 'Unknown';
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
