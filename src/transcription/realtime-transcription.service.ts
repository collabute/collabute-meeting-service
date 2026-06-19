import { DeepgramClient } from '@deepgram/sdk';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { TranscriptStoreService } from '../transcript-store';
import { PosthogAnalyticsService, PosthogLogsService } from '../ai';
import { DEEPGRAM_STREAMING_DIARIZATION_QUERY } from './deepgram-diarization-options';
import { resolveDominantSpeaker } from './realtime-transcription.util';
import type {
  AudioChunkPayload,
  LiveTranscriptChunk,
  RealtimeTranscriptPayload,
  SpeakerLabel,
} from './transcription.types';
import type { MeetingMode } from '../database/schema/enums';

type DeepgramListenSocket = Awaited<ReturnType<DeepgramClient['listen']['v1']['connect']>>;

/**
 * How long to wait for Deepgram to flush and close the socket after a
 * CloseStream before we force a hard close. Deepgram returns the final
 * Results almost immediately on CloseStream; this is a safety net.
 */
const GRACEFUL_CLOSE_TIMEOUT_MS = 2000;

interface LiveSession {
  meetingId: string;
  connection: DeepgramListenSocket;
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
  private readonly apiKey: string | null;
  private readonly sessions = new Map<string, LiveSession>();
  private readonly sessionStarts = new Map<string, Promise<LiveSession | null>>();
  /** Sessions currently flushing/closing, to avoid double CloseStream. */
  private readonly closingSessions = new Set<string>();
  /** Resolvers fired when a socket's 'close' event arrives, keyed by session. */
  private readonly closeWaiters = new Map<string, () => void>();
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
      this.apiKey = null;
    } else {
      this.apiKey = apiKey;
      this.client = new DeepgramClient({ apiKey });
      this.startCleanupInterval();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopCleanupInterval();
    await Promise.all(
      [...this.sessions.values()].map((session) =>
        this.gracefullyCloseSession(session.meetingId, session.source),
      ),
    );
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
    void this.processAudioChunkAsync(chunk);
  }

  private async processAudioChunkAsync(chunk: AudioChunkPayload): Promise<void> {
    if (!this.client) {
      this.logger.warn('Deepgram not available, skipping audio chunk');
      return;
    }

    if (this.getMeetingMode(chunk.meetingId) === 'MEETING_ROOM' && chunk.source === 'system') {
      return;
    }

    const session = await this.getOrCreateSession(chunk.meetingId, chunk.source);
    if (!session) {
      this.logger.error('Failed to create Deepgram session');
      return;
    }

    session.lastActivityAt = Date.now();

    const audioBuffer = this.decodeAudioChunk(chunk);
    if (!audioBuffer) {
      return;
    }

    try {
      const pcmPayload = new Uint8Array(
        audioBuffer.buffer,
        audioBuffer.byteOffset,
        audioBuffer.byteLength,
      );
      session.connection.sendMedia(pcmPayload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to send audio to Deepgram: ${message}`);
      this.closeSession(chunk.meetingId, chunk.source);
    }
  }

  closeSession(meetingId: string, source: 'system' | 'microphone'): void {
    void this.gracefullyCloseSession(meetingId, source);
  }

  closeAllSessions(meetingId: string): void {
    void this.gracefullyCloseAllSessions(meetingId);
  }

  /**
   * Flush Deepgram's server-side audio buffer before tearing down the socket.
   * A bare `connection.close()` drops any audio Deepgram has buffered but not
   * yet transcribed, silently truncating the final utterance of the meeting.
   * Sending CloseStream makes Deepgram emit the trailing final Results (which
   * the 'message' handler persists) and then close the socket itself.
   */
  private async gracefullyCloseSession(
    meetingId: string,
    source: 'system' | 'microphone',
  ): Promise<void> {
    const sessionKey = this.getSessionKey(meetingId, source);
    const session = this.sessions.get(sessionKey);

    if (!session || this.closingSessions.has(sessionKey)) {
      return;
    }
    this.closingSessions.add(sessionKey);

    try {
      session.connection.sendCloseStream({ type: 'CloseStream' });
      await this.waitForSocketClose(sessionKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(
        `Graceful Deepgram close failed for meeting ${meetingId} (${source}): ${message}`,
      );
    } finally {
      // If Deepgram already closed the socket, the 'close' handler removed it
      // from the map. Otherwise (timeout / flush failure) force a hard close.
      if (this.sessions.delete(sessionKey)) {
        try {
          session.connection.close();
        } catch {
          // Ignore close errors
        }
      }
      this.closingSessions.delete(sessionKey);
      this.logger.log(`Closed Deepgram session for meeting ${meetingId} (${source})`);
    }
  }

  private async gracefullyCloseAllSessions(meetingId: string): Promise<void> {
    // Keep the callback and meeting mode alive while flushing so the trailing
    // final chunk is emitted live and stored with the correct speaker label.
    await Promise.all([
      this.gracefullyCloseSession(meetingId, 'system'),
      this.gracefullyCloseSession(meetingId, 'microphone'),
    ]);
    this.unregisterCallback(meetingId);
    this.meetingModes.delete(meetingId);
  }

  /** Resolves when the socket's 'close' event fires, or after a timeout. */
  private waitForSocketClose(sessionKey: string): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const done = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.closeWaiters.delete(sessionKey);
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(done, GRACEFUL_CLOSE_TIMEOUT_MS);
      this.closeWaiters.set(sessionKey, done);
    });
  }

  private async getOrCreateSession(
    meetingId: string,
    source: 'system' | 'microphone',
  ): Promise<LiveSession | null> {
    const sessionKey = this.getSessionKey(meetingId, source);
    const existing = this.sessions.get(sessionKey);
    if (existing) {
      return existing;
    }

    let pending = this.sessionStarts.get(sessionKey);
    if (!pending) {
      pending = this.createSession(meetingId, source);
      this.sessionStarts.set(sessionKey, pending);
    }

    try {
      return await pending;
    } finally {
      this.sessionStarts.delete(sessionKey);
    }
  }

  private async createSession(
    meetingId: string,
    source: 'system' | 'microphone',
  ): Promise<LiveSession | null> {
    if (!this.client || !this.apiKey) {
      return null;
    }

    const sessionKey = this.getSessionKey(meetingId, source);

    try {
      const connection = await this.client.listen.v1.connect({
        Authorization: `Token ${this.apiKey}`,
        model: 'nova-3',
        language: 'multi',
        smart_format: 'true',
        punctuate: 'true',
        interim_results: 'true',
        utterance_end_ms: '1000',
        vad_events: 'true',
        encoding: 'linear16',
        sample_rate: '16000',
        channels: '1',
        queryParams: { ...DEEPGRAM_STREAMING_DIARIZATION_QUERY },
      });

      const session: LiveSession = {
        meetingId,
        connection,
        source,
        startTime: Date.now(),
        lastActivityAt: Date.now(),
      };

      this.setupConnectionHandlers(session);
      connection.connect();
      await connection.waitForOpen();

      this.sessions.set(sessionKey, session);

      this.logger.log(
        `Created Deepgram live session for meeting ${meetingId} (${source}) with diarize=${DEEPGRAM_STREAMING_DIARIZATION_QUERY.diarize}`,
      );
      this.captureDeepgramEvent(meetingId, 'deepgram_session_created', {
        source,
        sessionKey,
        diarize: DEEPGRAM_STREAMING_DIARIZATION_QUERY.diarize,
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

    connection.on('open', () => {
      this.logger.log(`Deepgram session started for meeting ${meetingId} (${source})`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_opened', {
        source,
      });
    });

    connection.on('message', (data) => {
      if (data.type !== 'Results') {
        return;
      }

      const alternative = data.channel?.alternatives?.[0];
      if (!alternative?.transcript) {
        return;
      }

      const words = alternative.words ?? [];
      const startTime = words[0]?.start ?? 0;
      const endTime = words[words.length - 1]?.end ?? startTime;

      const speakerNum = resolveDominantSpeaker(words);
      const mode = this.getMeetingMode(meetingId);
      let speaker: SpeakerLabel = 'unknown';
      if (mode === 'MEETING_ROOM' && source === 'microphone') {
        speaker = speakerNum !== undefined ? `them-${speakerNum}` : 'room';
      } else if (source === 'microphone') {
        speaker = 'me';
      } else if (speakerNum !== undefined) {
        speaker = `them-${speakerNum}`;
      }

      const isFinal = data.is_final ?? false;

      const payload: RealtimeTranscriptPayload = {
        id: createId(),
        meetingId,
        text: alternative.transcript,
        speaker,
        startTime: session.startTime / 1000 + startTime,
        endTime: session.startTime / 1000 + endTime,
        confidence: alternative.confidence ?? 0,
        isFinal,
        source,
      };

      if (isFinal) {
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

      if (isFinal && alternative.transcript.trim()) {
        const callback = this.callbacks.get(meetingId);
        if (callback) {
          callback(payload);
        }

        void this.storeTranscriptChunk({
          ...payload,
          timestamp: Date.now(),
        });
      }
    });

    connection.on('error', (error: Error) => {
      this.logger.error(`Deepgram error for meeting ${meetingId}: ${error.message}`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_error', {
        source,
        error: error.message,
      });
    });

    connection.on('close', () => {
      const sessionKey = this.getSessionKey(meetingId, source);
      this.sessions.delete(sessionKey);
      this.closeWaiters.get(sessionKey)?.();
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
      const float32Buffer = Buffer.from(chunk.data, 'base64');

      const floatArray = new Float32Array(
        float32Buffer.buffer,
        float32Buffer.byteOffset,
        float32Buffer.length / 4,
      );

      const int16Array = new Int16Array(floatArray.length);
      for (let i = 0; i < floatArray.length; i++) {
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
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      const staleThreshold = 60000;

      for (const [key, session] of this.sessions.entries()) {
        if (now - session.lastActivityAt > staleThreshold) {
          this.logger.log(`Cleaning up stale session for meeting ${session.meetingId}`);
          try {
            session.connection.close();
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
