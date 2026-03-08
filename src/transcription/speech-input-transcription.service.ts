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
import type { SpeechInputChunkPayload } from '../websocket/websocket.types';

interface SpeechInputSession {
  sessionId: string;
  connection: ListenLiveClient;
  startTime: number;
  lastActivityAt: number;
}

interface SpeechInputTranscriptEvent {
  id: string;
  sessionId: string;
  text: string;
  isFinal: boolean;
  createdAt: number;
}

type SpeechInputCallback = (payload: SpeechInputTranscriptEvent) => void;

@Injectable()
export class SpeechInputTranscriptionService implements OnModuleDestroy {
  private readonly logger = new Logger(SpeechInputTranscriptionService.name);
  private readonly client: DeepgramClient | null;
  private readonly sessions = new Map<string, SpeechInputSession>();
  private readonly callbacks = new Map<string, SpeechInputCallback>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('DEEPGRAM_API_KEY');
    if (!apiKey) {
      this.logger.warn(
        'DEEPGRAM_API_KEY not configured - speech input transcription disabled',
      );
      this.client = null;
    } else {
      this.client = createClient(apiKey);
      this.startCleanupInterval();
    }
  }

  onModuleDestroy(): void {
    this.stopCleanupInterval();
    for (const sessionId of this.sessions.keys()) {
      this.stopSession(sessionId);
    }
  }

  isAvailable(): boolean {
    return this.client !== null;
  }

  startSession(sessionId: string): boolean {
    if (!this.client) {
      return false;
    }

    if (this.sessions.has(sessionId)) {
      return true;
    }

    const connection = this.client.listen.live({
      model: 'nova-3',
      language: 'en',
      smart_format: true,
      punctuate: true,
      interim_results: true,
      utterance_end_ms: 1000,
      vad_events: true,
      encoding: 'linear16',
      sample_rate: 16000,
      channels: 1,
    });

    const session: SpeechInputSession = {
      sessionId,
      connection,
      startTime: Date.now(),
      lastActivityAt: Date.now(),
    };

    this.setupConnectionHandlers(session);
    this.sessions.set(sessionId, session);
    this.logger.log(`Created speech input session ${sessionId}`);
    return true;
  }

  stopSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.callbacks.delete(sessionId);
      return;
    }

    try {
      session.connection.requestClose();
    } catch {
      // ignore close errors
    }

    this.sessions.delete(sessionId);
    this.callbacks.delete(sessionId);
    this.logger.log(`Closed speech input session ${sessionId}`);
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  registerCallback(sessionId: string, callback: SpeechInputCallback): void {
    this.callbacks.set(sessionId, callback);
  }

  unregisterCallback(sessionId: string): void {
    this.callbacks.delete(sessionId);
  }

  processAudioChunk(chunk: SpeechInputChunkPayload): void {
    const session = this.sessions.get(chunk.sessionId);
    if (!session) {
      this.logger.warn(`Speech input session ${chunk.sessionId} not found`);
      return;
    }

    const audioBuffer = this.decodeAudioChunk(chunk);
    if (!audioBuffer) {
      return;
    }

    session.lastActivityAt = Date.now();

    try {
      const arrayBuffer = audioBuffer.buffer.slice(
        audioBuffer.byteOffset,
        audioBuffer.byteOffset + audioBuffer.byteLength,
      );
      session.connection.send(arrayBuffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(
        `Failed to send speech input audio for ${chunk.sessionId}: ${message}`,
      );
      this.stopSession(chunk.sessionId);
    }
  }

  private setupConnectionHandlers(session: SpeechInputSession): void {
    const { connection, sessionId } = session;

    connection.on(LiveTranscriptionEvents.Open, () => {
      this.logger.log(`Speech input session opened ${sessionId}`);
    });

    connection.on(
      LiveTranscriptionEvents.Transcript,
      (data: LiveTranscriptionEvent) => {
        const alternative = data.channel?.alternatives?.[0];
        const text = alternative?.transcript?.trim();
        if (!text) {
          return;
        }

        const callback = this.callbacks.get(sessionId);
        if (!callback) {
          return;
        }

        callback({
          id: createId(),
          sessionId,
          text,
          // Deepgram marks partial finalized spans with `is_final`, but we only
          // want to commit text into the draft once the utterance is complete.
          isFinal: data.speech_final ?? false,
          createdAt: Date.now(),
        });
      },
    );

    connection.on(LiveTranscriptionEvents.Error, (error: Error) => {
      this.logger.error(
        `Speech input transcription error for ${sessionId}: ${error.message}`,
      );
    });

    connection.on(LiveTranscriptionEvents.Close, () => {
      this.sessions.delete(sessionId);
      this.callbacks.delete(sessionId);
      this.logger.log(`Speech input session closed ${sessionId}`);
    });
  }

  private decodeAudioChunk(chunk: SpeechInputChunkPayload): Buffer | null {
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
      this.logger.error(
        `Failed to decode speech input audio for ${chunk.sessionId}: ${message}`,
      );
      return null;
    }
  }

  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      const staleThreshold = 60000;

      for (const [sessionId, session] of this.sessions.entries()) {
        if (now - session.lastActivityAt > staleThreshold) {
          this.logger.log(`Cleaning up stale speech input session ${sessionId}`);
          this.stopSession(sessionId);
        }
      }
    }, 30000);
  }

  private stopCleanupInterval(): void {
    if (!this.cleanupInterval) {
      return;
    }

    clearInterval(this.cleanupInterval);
    this.cleanupInterval = null;
  }
}
