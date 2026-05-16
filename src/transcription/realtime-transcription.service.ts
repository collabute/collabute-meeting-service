import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createClient,
  LiveTranscriptionEvents,
  type DeepgramClient,
  type ListenLiveClient,
  type LiveTranscriptionEvent,
} from '@deepgram/sdk';
import { createId } from '@paralleldrive/cuid2';
import { TranscriptStoreService } from '../transcript-store';
import { PosthogAnalyticsService, PosthogLogsService } from '../ai';
import type {
  AudioChunkPayload,
  LiveTranscriptChunk,
  RealtimeTranscriptPayload,
  SpeakerLabel,
} from './transcription.types';
import type { MeetingMode } from '../database/schema/enums';

interface LiveSession {
  meetingId: string;
  connection: ListenLiveClient;
  source: 'system' | 'microphone';
  startTime: number;
  lastActivityAt: number;
}

type TranscriptCallback = (payload: RealtimeTranscriptPayload) => void;

@Injectable()
export class RealtimeTranscriptionService implements OnModuleDestroy {
  readonly providerName = 'deepgram' as const;
  private readonly logger = new Logger(RealtimeTranscriptionService.name);
  private readonly client: DeepgramClient | null;
  private readonly sessions = new Map<string, LiveSession>();
  private readonly callbacks = new Map<string, TranscriptCallback>();
  /** Per-meeting capture mode. Absent => STANDARD. */
  private readonly meetingModes = new Map<string, MeetingMode>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly analytics: PosthogAnalyticsService,
    private readonly posthogLogs: PosthogLogsService,
  ) {
    const apiKey = this.configService.get<string>('DEEPGRAM_API_KEY');
    if (!apiKey) {
      this.logger.warn('DEEPGRAM_API_KEY not configured - real-time transcription disabled');
      this.client = null;
    } else {
      this.client = createClient(apiKey);
      this.startCleanupInterval();
    }
  }

  onModuleDestroy(): void {
    this.stopCleanupInterval();
    for (const session of this.sessions.values()) {
      this.closeSession(session.meetingId, session.source);
    }
  }

  isAvailable(): boolean {
    return this.client !== null;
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

  /** Called by the WS handler after it persists the mode to the DB. */
  setMeetingMode(meetingId: string, mode: MeetingMode): void {
    this.meetingModes.set(meetingId, mode);
  }

  getMeetingMode(meetingId: string): MeetingMode {
    return this.meetingModes.get(meetingId) ?? 'STANDARD';
  }

  processAudioChunk(chunk: AudioChunkPayload): void {
    if (!this.client) {
      this.logger.warn('Deepgram not available, skipping audio chunk');
      return;
    }

    // Defense in depth: desktop should have stopped sending system chunks
    // after mode lock, but drop them here too in case of stale buffers.
    if (this.getMeetingMode(chunk.meetingId) === 'MEETING_ROOM' && chunk.source === 'system') {
      return;
    }

    const sessionKey = this.getSessionKey(chunk.meetingId, chunk.source);
    let session = this.sessions.get(sessionKey);

    if (!session) {
      const newSession = this.createSession(chunk.meetingId, chunk.source);
      if (!newSession) {
        this.logger.error('Failed to create Deepgram session');
        return;
      }
      session = newSession;
    }

    session.lastActivityAt = Date.now();

    const audioBuffer = this.decodeAudioChunk(chunk);
    if (!audioBuffer) {
      return;
    }

    try {
      const arrayBuffer = audioBuffer.buffer.slice(
        audioBuffer.byteOffset,
        audioBuffer.byteOffset + audioBuffer.byteLength,
      );
      session.connection.send(arrayBuffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to send audio to Deepgram: ${message}`);
      this.closeSession(chunk.meetingId, chunk.source);
    }
  }

  closeSession(meetingId: string, source: 'system' | 'microphone'): void {
    const sessionKey = this.getSessionKey(meetingId, source);
    const session = this.sessions.get(sessionKey);

    if (session) {
      try {
        session.connection.requestClose();
      } catch {
        // Ignore close errors
      }
      this.sessions.delete(sessionKey);
      this.logger.log(`Closed Deepgram session for meeting ${meetingId} (${source})`);
    }
  }

  closeAllSessions(meetingId: string): void {
    this.closeSession(meetingId, 'system');
    this.closeSession(meetingId, 'microphone');
    this.unregisterCallback(meetingId);
    this.meetingModes.delete(meetingId);
  }

  private createSession(meetingId: string, source: 'system' | 'microphone'): LiveSession | null {
    if (!this.client) {
      return null;
    }

    const sessionKey = this.getSessionKey(meetingId, source);

    try {
      const connection = this.client.listen.live({
        model: 'nova-3',
        language: 'multi',
        smart_format: true,
        punctuate: true,
        diarize: true,
        interim_results: true,
        utterance_end_ms: 1000,
        vad_events: true,
        encoding: 'linear16',
        sample_rate: 16000,
        channels: 1,
      });

      const session: LiveSession = {
        meetingId,
        connection,
        source,
        startTime: Date.now(),
        lastActivityAt: Date.now(),
      };

      this.setupConnectionHandlers(session);
      this.sessions.set(sessionKey, session);

      this.logger.log(`Created Deepgram live session for meeting ${meetingId} (${source})`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_created', {
        source,
        sessionKey,
      });

      return session;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to create Deepgram session: ${message}`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_create_failed', {
        source,
        error: message,
      });
      return null;
    }
  }

  private setupConnectionHandlers(session: LiveSession): void {
    const { connection, meetingId, source } = session;

    connection.on(LiveTranscriptionEvents.Open, () => {
      this.logger.log(`Deepgram session started for meeting ${meetingId} (${source})`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_opened', {
        source,
      });
    });

    connection.on(LiveTranscriptionEvents.Transcript, (data: LiveTranscriptionEvent) => {
      const alternative = data.channel?.alternatives?.[0];
      if (!alternative?.transcript) {
        return;
      }

      const words = alternative.words ?? [];
      const startTime = words[0]?.start ?? 0;
      const endTime = words[words.length - 1]?.end ?? startTime;

      // Determine speaker based on source, mode, and diarization.
      // In MEETING_ROOM mode (single mic in a physical room), we intentionally
      // drop speaker labels and emit everything as "room".
      const speakerNum = words[0]?.speaker;
      const mode = this.getMeetingMode(meetingId);
      let speaker: SpeakerLabel = 'unknown';
      if (mode === 'MEETING_ROOM' && source === 'microphone') {
        speaker = 'room';
      } else if (source === 'microphone') {
        speaker = 'me';
      } else if (speakerNum !== undefined) {
        // Use diarization speaker number for system audio
        speaker = `them-${speakerNum}`;
      }

      const payload: RealtimeTranscriptPayload = {
        id: createId(),
        meetingId,
        text: alternative.transcript,
        speaker,
        startTime: session.startTime / 1000 + startTime,
        endTime: session.startTime / 1000 + endTime,
        confidence: alternative.confidence ?? 0,
        isFinal: data.is_final ?? false,
        source,
      };

      // Log transcript results (final transcripts at INFO level, interim at DEBUG)
      if (data.is_final) {
        this.logger.log(
          `[Deepgram] Final transcript (${source}/${speaker}): "${alternative.transcript}" [confidence: ${(alternative.confidence ?? 0).toFixed(2)}]`,
        );
        this.captureDeepgramEvent(meetingId, 'deepgram_transcript_final', {
          source,
          speaker,
          confidence: alternative.confidence ?? 0,
          textLength: alternative.transcript.length,
          textPreview: alternative.transcript.slice(0, 200),
        });
      } else {
        this.logger.debug(`[Deepgram] Interim (${source}): "${alternative.transcript}"`);
      }

      // Only emit and store final transcripts with actual content
      if (data.is_final && alternative.transcript.trim()) {
        // Emit to callback for WebSocket
        const callback = this.callbacks.get(meetingId);
        if (callback) {
          callback(payload);
        }

        // Store final transcripts to Redis for AI
        void this.storeTranscriptChunk({
          ...payload,
          timestamp: Date.now(),
        });
      }
    });

    connection.on(LiveTranscriptionEvents.Error, (error: Error) => {
      this.logger.error(`Deepgram error for meeting ${meetingId}: ${error.message}`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_error', {
        source,
        error: error.message,
      });
    });

    connection.on(LiveTranscriptionEvents.Close, () => {
      const sessionKey = this.getSessionKey(meetingId, source);
      this.sessions.delete(sessionKey);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_closed', {
        source,
      });
    });
  }

  private async storeTranscriptChunk(chunk: LiveTranscriptChunk): Promise<void> {
    try {
      await this.transcriptStore.appendChunk({
        meetingId: chunk.meetingId,
        text: chunk.text,
        speaker: chunk.speaker,
        startTime: chunk.startTime,
        endTime: chunk.endTime,
        confidence: chunk.confidence,
        source: chunk.source,
        timestamp: chunk.timestamp,
        isFinal: chunk.isFinal,
      });
    } catch (error) {
      this.logger.error('Failed to store transcript chunk', error);
      this.captureDeepgramEvent(chunk.meetingId, 'deepgram_transcript_store_failed', {
        source: chunk.source,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  private decodeAudioChunk(chunk: AudioChunkPayload): Buffer | null {
    try {
      // Decode base64 to buffer containing Float32Array data
      const float32Buffer = Buffer.from(chunk.data, 'base64');

      // Convert Float32Array to Int16Array (PCM16) for Deepgram
      const floatArray = new Float32Array(
        float32Buffer.buffer,
        float32Buffer.byteOffset,
        float32Buffer.length / 4,
      );

      const int16Array = new Int16Array(floatArray.length);
      for (let i = 0; i < floatArray.length; i++) {
        // Clamp and convert float [-1, 1] to int16 [-32768, 32767]
        const sample = Math.max(-1, Math.min(1, floatArray[i]));
        int16Array[i] = Math.round(sample * 32767);
      }

      return Buffer.from(int16Array.buffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to decode audio chunk: ${message}`);
      this.captureDeepgramEvent(chunk.meetingId, 'deepgram_audio_chunk_decode_failed', {
        source: chunk.source,
        error: message,
        sequenceNumber: chunk.sequenceNumber,
      });
      return null;
    }
  }

  private getSessionKey(meetingId: string, source: 'system' | 'microphone'): string {
    return `${meetingId}:${source}`;
  }

  private startCleanupInterval(): void {
    // Clean up stale sessions every 30 seconds
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      const staleThreshold = 60000; // 1 minute of inactivity

      for (const [key, session] of this.sessions.entries()) {
        if (now - session.lastActivityAt > staleThreshold) {
          this.logger.log(`Cleaning up stale session for meeting ${session.meetingId}`);
          try {
            session.connection.requestClose();
          } catch {
            // Ignore
          }
          this.sessions.delete(key);
        }
      }
    }, 30000);
  }

  private stopCleanupInterval(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  private captureDeepgramEvent(
    meetingId: string,
    event: string,
    properties?: Record<string, unknown>,
  ): void {
    const mergedContext = {
      meetingId,
      provider: 'deepgram',
      event,
      ...properties,
    };

    if (this.analytics.isEnabled()) {
      this.analytics.captureEvent(
        event,
        {
          distinctId: 'system',
          traceId: meetingId,
          properties: { meetingId, provider: 'deepgram' },
        },
        properties,
      );
    }

    const isErrorEvent =
      event.includes('error') ||
      event.includes('failed') ||
      event.includes('decode_failed') ||
      event.includes('store_failed');

    const message = `Deepgram ${event}`;
    if (isErrorEvent) {
      this.posthogLogs.error(message, mergedContext);
    } else {
      this.posthogLogs.info(message, mergedContext);
    }
  }
}
