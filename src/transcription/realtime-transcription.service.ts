import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis';
import type {
  AudioChunkInput,
  LiveTranscriptChunk,
} from './transcription.types';

const LIVE_TRANSCRIPT_TTL = 24 * 60 * 60; // 24 hours

type TranscriptCallback = (chunk: LiveTranscriptChunk) => void;

@Injectable()
export class RealtimeTranscriptionService {
  private readonly logger = new Logger(RealtimeTranscriptionService.name);
  private readonly callbacks = new Map<string, TranscriptCallback>();
  private readonly deepgramEnabled: boolean;

  constructor(
    private readonly configService: ConfigService,
    private readonly redis: RedisService,
  ) {
    this.deepgramEnabled = !!this.configService.get<string>('DEEPGRAM_API_KEY');

    if (!this.deepgramEnabled) {
      this.logger.warn(
        'DEEPGRAM_API_KEY not configured - real-time transcription disabled',
      );
    }
  }

  isAvailable(): boolean {
    return this.deepgramEnabled && this.redis.isAvailable();
  }

  registerCallback(meetingId: string, callback: TranscriptCallback): void {
    this.callbacks.set(meetingId, callback);
  }

  unregisterCallback(meetingId: string): void {
    this.callbacks.delete(meetingId);
  }

  hasCallback(meetingId: string): boolean {
    return this.callbacks.has(meetingId);
  }

  async processAudioChunk(chunk: AudioChunkInput): Promise<void> {
    if (!this.isAvailable()) {
      this.logger.debug('Real-time transcription not available');
      return;
    }

    // Store metadata
    const metaKey = `live:meeting:${chunk.meetingId}:meta`;
    await this.redis.hset(metaKey, 'lastUpdated', Date.now().toString());
    await this.redis.expire(metaKey, LIVE_TRANSCRIPT_TTL);

    // In a full implementation, this would:
    // 1. Send audio to Deepgram WebSocket
    // 2. Receive transcription results
    // 3. Store in Redis
    // 4. Call registered callback

    this.logger.debug(
      `Processed audio chunk ${chunk.sequenceNumber} for meeting ${chunk.meetingId}`,
    );
  }

  async getTranscriptsInTimeWindow(
    meetingId: string,
    minutes: number,
  ): Promise<LiveTranscriptChunk[]> {
    const key = `live:meeting:${meetingId}`;
    const now = Date.now();
    const windowStart = now - minutes * 60 * 1000;

    const allChunks = await this.redis.lrangeJSON<LiveTranscriptChunk>(
      key,
      0,
      -1,
    );

    return allChunks.filter((chunk) => chunk.timestamp >= windowStart);
  }

  async storeLiveChunk(chunk: LiveTranscriptChunk): Promise<void> {
    const key = `live:meeting:${chunk.meetingId}`;
    await this.redis.lpushJSON(key, chunk);
    await this.redis.expire(key, LIVE_TRANSCRIPT_TTL);
  }

  closeAllSessions(meetingId: string): void {
    this.logger.log(`Closing all sessions for meeting ${meetingId}`);
    // Clean up any active Deepgram connections
  }
}
