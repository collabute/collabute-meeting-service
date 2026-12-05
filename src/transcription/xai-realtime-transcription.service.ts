import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import WebSocket from 'ws';
import { createId } from '@paralleldrive/cuid2';
import { TranscriptStoreService } from '../transcript-store';
import { PosthogAnalyticsService, PosthogLogsService } from '../ai';
import type {
  AudioChunkPayload,
  LiveTranscriptChunk,
  LiveTranscriptionProvider,
  MeetingMode,
  RealtimeTranscriptCallback,
  RealtimeTranscriptPersistenceFence,
  RealtimeTranscriptPayload,
  SpeakerLabel,
} from './transcription.types';
import type { XaiTranscriptionLanguage } from '../config/xai-transcription.config';
import { outboundWebSocketOptions } from './outbound-tls';

/**
 * One live session per (meetingId, source) pair — mirrors the Deepgram service.
 * Each session owns a single WebSocket to xAI that stays open for the lifetime
 * of the meeting. xAI auto-resets after transcript.done so we can keep
 * streaming without reconnecting.
 */
interface XaiSession {
  meetingId: string;
  generation: number;
  ws: WebSocket;
  source: 'system' | 'microphone';
  language?: XaiTranscriptionLanguage;
  startTime: number;
  lastActivityAt: number;
  /** True once the server has emitted transcript.created. */
  ready: boolean;
  /** Audio frames waiting for the provider's `transcript.created` acknowledgement. */
  pendingFrames: PendingFrame[];
  /**
   * One stable renderer ID for every xAI utterance. xAI emits partial,
   * chunk-final, and speech-final events for the same spoken phrase; using a
   * fresh ID for each event makes clients append the hypotheses as duplicates.
   */
  currentUtteranceId: string | null;
  /**
   * Fingerprint of the most recently stored utterance — used as a safety guard
   * if xAI retransmits the same speech_final=true event. Timestamps are part of
   * the fingerprint so intentionally repeated phrases are still preserved.
   */
  lastStoredUtteranceFingerprint: string;
  /** If set, don't recreate this session before this timestamp (ms). */
  reconnectAfter?: number;
}

interface PendingFrame {
  buffer: Buffer;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface XaiWord {
  text: string;
  start: number;
  end: number;
  speaker?: number;
}

interface XaiTranscriptEvent {
  type: 'transcript.created' | 'transcript.partial' | 'transcript.done' | 'error';
  text?: string;
  words?: XaiWord[];
  is_final?: boolean;
  speech_final?: boolean;
  start?: number;
  duration?: number;
  channel_index?: number;
  message?: string;
}

const XAI_WS_URL = 'wss://api.x.ai/v1/stt';
const GRACEFUL_CLOSE_TIMEOUT_MS = 2000;
const FRAME_ACCEPT_TIMEOUT_MS = 10_000;

export function buildXaiStreamingUrl(language?: XaiTranscriptionLanguage): string {
  const url = new URL(XAI_WS_URL);
  url.searchParams.set('sample_rate', '16000');
  url.searchParams.set('encoding', 'pcm');
  url.searchParams.set('interim_results', 'true');
  url.searchParams.set('diarize', 'true');
  if (language) url.searchParams.set('language', language);
  return url.toString();
}

@Injectable()
export class XaiRealtimeTranscriptionService implements LiveTranscriptionProvider, OnModuleDestroy {
  readonly providerName = 'xai' as const;
  private readonly logger = new Logger(XaiRealtimeTranscriptionService.name);
  private readonly apiKey: string | null;
  private readonly sessions = new Map<string, XaiSession>();
  private readonly callbacks = new Map<string, RealtimeTranscriptCallback>();
  /** Positive generations fail closed unless the gateway supplied an ownership fence. */
  private readonly persistenceFences = new Map<string, RealtimeTranscriptPersistenceFence>();
  private readonly closeWaiters = new Map<string, () => void>();
  private readonly pendingTranscriptStores = new Map<string, Set<Promise<void>>>();
  /** Per-meeting capture mode. Absent => STANDARD. */
  private readonly meetingModes = new Map<string, MeetingMode>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly analytics: PosthogAnalyticsService,
    private readonly posthogLogs: PosthogLogsService,
  ) {
    const apiKey = this.configService.get<string>('XAI_API_KEY');
    if (!apiKey) {
      this.logger.warn('XAI_API_KEY not configured - xAI real-time transcription disabled');
      this.apiKey = null;
    } else {
      this.apiKey = apiKey;
      this.startCleanupInterval();
    }
  }

  onModuleDestroy(): void {
    this.stopCleanupInterval();
    for (const session of this.sessions.values()) {
      this.closeSession(session.meetingId, session.source, session.generation);
    }
  }

  isAvailable(): boolean {
    return this.apiKey !== null;
  }

  registerCallback(
    meetingId: string,
    callback: RealtimeTranscriptCallback,
    generation = 0,
    persistenceFence?: RealtimeTranscriptPersistenceFence,
  ): void {
    const captureKey = this.getCaptureKey(meetingId, generation);
    this.callbacks.set(captureKey, callback);
    if (generation > 0) {
      this.persistenceFences.set(captureKey, persistenceFence ?? (async () => false));
    }
  }

  unregisterCallback(meetingId: string, generation = 0): void {
    const captureKey = this.getCaptureKey(meetingId, generation);
    this.callbacks.delete(captureKey);
    this.persistenceFences.delete(captureKey);
  }

  hasCallback(meetingId: string, generation = 0): boolean {
    return this.callbacks.has(this.getCaptureKey(meetingId, generation));
  }

  setMeetingMode(meetingId: string, mode: MeetingMode, generation = 0): void {
    this.meetingModes.set(this.getCaptureKey(meetingId, generation), mode);
  }

  getMeetingMode(meetingId: string, generation = 0): MeetingMode {
    return this.meetingModes.get(this.getCaptureKey(meetingId, generation)) ?? 'STANDARD';
  }

  async processAudioChunk(chunk: AudioChunkPayload): Promise<void> {
    if (!this.apiKey) {
      throw new Error('xAI not available');
    }

    // Defense in depth: desktop should stop sending system chunks once the
    // meeting locks into MEETING_ROOM, but drop them here too in case of
    // stale buffers or races.
    const generation = chunk.captureGeneration ?? 0;
    if (
      this.getMeetingMode(chunk.meetingId, generation) === 'MEETING_ROOM' &&
      chunk.source === 'system'
    ) {
      return;
    }

    const sessionKey = this.getSessionKey(chunk.meetingId, chunk.source, generation);
    let session = this.sessions.get(sessionKey);

    if (!session) {
      const created = this.createSession(
        chunk.meetingId,
        chunk.source,
        generation,
        chunk.transcriptionLanguage,
      );
      if (!created) {
        throw new Error('Failed to create xAI session');
      }
      session = created;
    } else if (session.language !== chunk.transcriptionLanguage) {
      throw new Error('xAI transcription language changed mid-session');
    }

    // If the session hit an error (e.g. "Too many pings") and is in backoff,
    // drop chunks until the backoff expires. This prevents a tight reconnect
    // loop that would hammer xAI and burn API quota.
    if (session.reconnectAfter && Date.now() < session.reconnectAfter) {
      throw new Error('xAI session is reconnecting');
    }

    session.lastActivityAt = Date.now();

    const audioBuffer = this.decodeAudioChunk(chunk);
    if (!audioBuffer) throw new Error('Failed to decode audio chunk');

    if (!session.ready || session.ws.readyState !== WebSocket.OPEN) {
      await this.enqueuePendingFrame(session, audioBuffer);
      return;
    }

    try {
      session.ws.send(audioBuffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to send audio to xAI: ${message}`);
      this.closeSession(chunk.meetingId, chunk.source, generation);
      throw error;
    }
  }

  closeSession(meetingId: string, source: 'system' | 'microphone', generation = 0): void {
    const sessionKey = this.getSessionKey(meetingId, source, generation);
    const session = this.sessions.get(sessionKey);
    if (!session) return;

    this.closeWaiters.get(sessionKey)?.();
    this.rejectPendingFrames(session, new Error('xAI session closed before accepting audio'));
    try {
      session.ws.close();
    } catch {
      // Ignore.
    }
    this.sessions.delete(sessionKey);
    this.logger.log(`Closed xAI session for meeting ${meetingId} (${source})`);
  }

  async closeAllSessions(meetingId: string, generation = 0): Promise<void> {
    await Promise.all([
      this.gracefullyCloseSession(meetingId, 'system', generation),
      this.gracefullyCloseSession(meetingId, 'microphone', generation),
    ]);
    await this.waitForTranscriptStores(meetingId);
    this.unregisterCallback(meetingId, generation);
    this.meetingModes.delete(this.getCaptureKey(meetingId, generation));
  }

  // --- Internals ---

  private createSession(
    meetingId: string,
    source: 'system' | 'microphone',
    generation = 0,
    language?: XaiTranscriptionLanguage,
  ): XaiSession | null {
    if (!this.apiKey) return null;

    const sessionKey = this.getSessionKey(meetingId, source, generation);
    try {
      const ws = new WebSocket(
        buildXaiStreamingUrl(language),
        outboundWebSocketOptions({
          headers: { Authorization: `Bearer ${this.apiKey}` },
        }),
      );

      const session: XaiSession = {
        meetingId,
        generation,
        ws,
        source,
        language,
        startTime: Date.now(),
        lastActivityAt: Date.now(),
        ready: false,
        pendingFrames: [],
        currentUtteranceId: null,
        lastStoredUtteranceFingerprint: '',
      };

      this.setupConnectionHandlers(session);
      this.sessions.set(sessionKey, session);

      this.logger.log(
        `Opening xAI live session for meeting ${meetingId} (${source})` +
          (language ? ` with language=${language}` : ''),
      );
      this.capture(meetingId, 'xai_session_opening', { source, sessionKey, language });

      return session;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to create xAI session: ${message}`);
      this.capture(meetingId, 'xai_session_create_failed', { source, error: message });
      return null;
    }
  }

  private setupConnectionHandlers(session: XaiSession): void {
    const { ws, meetingId, source } = session;

    ws.on('open', () => {
      this.logger.log(`xAI socket opened for meeting ${meetingId} (${source})`);
    });

    ws.on('message', (data: WebSocket.RawData) => {
      const text =
        typeof data === 'string'
          ? data
          : Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Buffer.concat(data as Buffer[]).toString('utf8');

      let event: XaiTranscriptEvent;
      try {
        event = JSON.parse(text) as XaiTranscriptEvent;
      } catch {
        this.logger.warn(`Non-JSON message from xAI: ${text.slice(0, 120)}`);
        return;
      }

      this.handleEvent(session, event);
    });

    ws.on('error', (error: Error) => {
      this.logger.error(`xAI socket error for meeting ${meetingId} (${source}): ${error.message}`);
      this.capture(meetingId, 'xai_session_error', { source, error: error.message });
      this.closeSession(meetingId, source, session.generation);
    });

    ws.on('close', (code: number, reason: Buffer) => {
      const sessionKey = this.getSessionKey(meetingId, source, session.generation);
      this.closeWaiters.get(sessionKey)?.();
      this.rejectPendingFrames(session, new Error('xAI session closed before accepting audio'));
      this.sessions.delete(sessionKey);
      this.logger.log(
        `xAI socket closed for meeting ${meetingId} (${source}) code=${code} reason=${reason.toString()}`,
      );
      this.capture(meetingId, 'xai_session_closed', { source, code });
    });
  }

  private handleEvent(session: XaiSession, event: XaiTranscriptEvent): void {
    switch (event.type) {
      case 'transcript.created':
        session.ready = true;
        this.flushPendingFrames(session);
        return;

      case 'transcript.partial':
        this.emitTranscript(session, event);
        return;

      case 'transcript.done':
        // Docs say transcript.done text is the "remaining" tail or empty.
        // In practice xAI has been observed to put the full session text
        // here, which caused a duplicate block containing all prior
        // utterances concatenated. We log it for visibility but do NOT
        // store — speech_final=true events already covered each utterance.
        this.logger.log(
          `[xAI] transcript.done (${session.source}) text="${(event.text ?? '').slice(0, 200)}" (not stored)`,
        );
        this.closeWaiters.get(
          this.getSessionKey(session.meetingId, session.source, session.generation),
        )?.();
        return;

      case 'error':
        this.logger.error(
          `xAI error event for meeting ${session.meetingId} (${session.source}): ${event.message ?? 'unknown'}`,
        );
        this.capture(session.meetingId, 'xai_server_error', {
          source: session.source,
          message: event.message,
        });
        // xAI occasionally returns HTTP/2 "Too many pings" (status: Unavailable).
        // Close the session immediately so the next chunk triggers a fresh
        // connection. Add a 5 s backoff so we don't loop rapidly if the
        // server is rate-limiting the API key.
        if (event.message?.toLowerCase().includes('too many pings')) {
          session.reconnectAfter = Date.now() + 5000;
        }
        this.closeSession(session.meetingId, session.source, session.generation);
        return;

      default:
        this.logger.debug(`Unhandled xAI event type: ${event.type}`);
    }
  }

  private emitTranscript(session: XaiSession, event: XaiTranscriptEvent): void {
    const text = (event.text ?? '').trim();
    if (!text) return;

    const words = event.words ?? [];
    const firstStart = words[0]?.start ?? event.start ?? 0;
    const lastEnd = words[words.length - 1]?.end ?? firstStart;
    const isFinal = event.is_final === true;
    // Per xAI docs: is_final=true + speech_final=false is a "chunk final"
    // (~3s of locked text, superseded by the later utterance-final).
    // is_final=true + speech_final=true is the COMPLETE stitched utterance.
    // We must store ONLY utterance finals — storing chunks too produces
    // nested duplicates because the utterance-final contains the chunks'
    // text concatenated.
    const isUtteranceFinal = isFinal && event.speech_final === true;

    const normalized = this.normalize(text);
    const utteranceFingerprint = `${normalized}|${firstStart}|${lastEnd}`;
    if (isUtteranceFinal && session.lastStoredUtteranceFingerprint === utteranceFingerprint) {
      this.logger.warn(
        `[xAI] Suppressed retransmitted utterance-final (${session.source}): "${text.slice(0, 80)}..."`,
      );
      return;
    }

    const mode = this.getMeetingMode(session.meetingId, session.generation);
    const speakerNum = words[0]?.speaker;
    let speaker: SpeakerLabel = 'unknown';
    if (mode === 'MEETING_ROOM' && session.source === 'microphone') {
      speaker = 'room';
    } else if (session.source === 'microphone') {
      speaker = 'me';
    } else if (speakerNum !== undefined) {
      speaker = `them-${speakerNum}`;
    }

    const payload: RealtimeTranscriptPayload = {
      id: session.currentUtteranceId ?? createId(),
      meetingId: session.meetingId,
      text,
      speaker,
      startTime: session.startTime / 1000 + firstStart,
      endTime: session.startTime / 1000 + lastEnd,
      confidence: 1,
      // A chunk-final is still an intermediate UI hypothesis. Only
      // speech_final completes the stable live segment.
      isFinal: isUtteranceFinal,
      source: session.source,
    };

    session.currentUtteranceId = isUtteranceFinal ? null : payload.id;

    // Verbose logging so we can see exactly what xAI is emitting when
    // duplicates reappear. Includes both flags explicitly so we can tell
    // chunk-final from utterance-final in the log stream.
    if (isUtteranceFinal) {
      this.logger.log(`[xAI] speech_final=true (${session.source}/${speaker}) text="${text}"`);
      this.capture(session.meetingId, 'xai_utterance_final', {
        source: session.source,
        speaker,
        textLength: text.length,
      });
    } else if (isFinal) {
      this.logger.log(`[xAI] is_final=true speech_final=false (${session.source}) text="${text}"`);
    } else {
      this.logger.debug(`[xAI] interim (${session.source}): "${text}"`);
    }

    const callback = this.callbacks.get(this.getCaptureKey(session.meetingId, session.generation));
    if (callback) callback(payload);

    if (isUtteranceFinal) {
      session.lastStoredUtteranceFingerprint = utteranceFingerprint;
      this.trackTranscriptStore(
        session.meetingId,
        this.storeTranscriptChunkIfCurrent(
          { ...payload, timestamp: Date.now() },
          session.generation,
        ),
      );
    }
  }

  private normalize(text: string): string {
    return text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private flushPendingFrames(session: XaiSession): void {
    if (session.pendingFrames.length === 0) return;
    const frames = session.pendingFrames.splice(0);
    this.logger.log(
      `Flushing ${frames.length} buffered xAI frames for ${session.meetingId} (${session.source})`,
    );
    for (const frame of frames) {
      try {
        session.ws.send(frame.buffer);
        frame.resolve();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        this.logger.error(`Failed to flush buffered frame: ${message}`);
        frame.reject(error instanceof Error ? error : new Error(message));
        for (const remaining of frames.slice(frames.indexOf(frame) + 1)) {
          remaining.reject(new Error('xAI session closed before accepting audio'));
        }
        this.closeSession(session.meetingId, session.source, session.generation);
        return;
      }
    }
  }

  private async gracefullyCloseSession(
    meetingId: string,
    source: 'system' | 'microphone',
    generation = 0,
  ): Promise<void> {
    const sessionKey = this.getSessionKey(meetingId, source, generation);
    const session = this.sessions.get(sessionKey);
    if (!session) return;

    if (session.ws.readyState === WebSocket.OPEN && session.ready) {
      const done = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.closeWaiters.delete(sessionKey);
          resolve();
        };
        const timer = setTimeout(finish, GRACEFUL_CLOSE_TIMEOUT_MS);
        this.closeWaiters.set(sessionKey, finish);
      });
      try {
        session.ws.send(JSON.stringify({ type: 'audio.done' }));
        await done;
      } catch {
        // The durable caller will still retain/retry unacknowledged chunks.
      }
    }

    this.closeSession(meetingId, source, generation);
  }

  private rejectPendingFrames(session: XaiSession, error: Error): void {
    const frames = session.pendingFrames.splice(0);
    for (const frame of frames) frame.reject(error);
  }

  private enqueuePendingFrame(session: XaiSession, buffer: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const pending: PendingFrame = {
        buffer,
        resolve: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const index = session.pendingFrames.indexOf(pending);
        if (index >= 0) session.pendingFrames.splice(index, 1);
        pending.reject(new Error('xAI did not accept audio before the timeout'));
      }, FRAME_ACCEPT_TIMEOUT_MS);
      session.pendingFrames.push(pending);
    });
  }

  private trackTranscriptStore(meetingId: string, operation: Promise<void>): void {
    const pending = this.pendingTranscriptStores.get(meetingId) ?? new Set<Promise<void>>();
    pending.add(operation);
    this.pendingTranscriptStores.set(meetingId, pending);
    void operation.finally(() => {
      pending.delete(operation);
      if (pending.size === 0) this.pendingTranscriptStores.delete(meetingId);
    });
  }

  private async waitForTranscriptStores(meetingId: string): Promise<void> {
    const pending = this.pendingTranscriptStores.get(meetingId);
    if (pending?.size) await Promise.all([...pending]);
  }

  private async storeTranscriptChunk(chunk: LiveTranscriptChunk): Promise<void> {
    try {
      await this.transcriptStore.appendChunk({
        meetingId: chunk.meetingId,
        text: chunk.text,
        speaker: chunk.speaker,
        timestamp: chunk.timestamp,
        isFinal: chunk.isFinal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error('Failed to store xAI transcript chunk', error);
      this.capture(chunk.meetingId, 'xai_transcript_store_failed', {
        source: chunk.source,
        error: message,
      });
    }
  }

  private async storeTranscriptChunkIfCurrent(
    chunk: LiveTranscriptChunk,
    generation: number,
  ): Promise<void> {
    if (generation > 0) {
      const fence = this.persistenceFences.get(this.getCaptureKey(chunk.meetingId, generation));
      if (!fence || !(await fence())) return;
    }
    await this.storeTranscriptChunk(chunk);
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
      this.capture(chunk.meetingId, 'xai_audio_chunk_decode_failed', {
        source: chunk.source,
        error: message,
        sequenceNumber: chunk.sequenceNumber,
      });
      return null;
    }
  }

  private getCaptureKey(meetingId: string, generation: number): string {
    return `${meetingId}:g${generation}`;
  }

  private getSessionKey(
    meetingId: string,
    source: 'system' | 'microphone',
    generation = 0,
  ): string {
    return `${this.getCaptureKey(meetingId, generation)}:${source}`;
  }

  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      const staleThreshold = 60_000; // 1 minute of inactivity
      for (const [key, session] of this.sessions.entries()) {
        if (now - session.lastActivityAt > staleThreshold) {
          this.logger.log(
            `Cleaning up stale xAI session for meeting ${session.meetingId} (${session.source})`,
          );
          try {
            session.ws.close();
          } catch {
            // Ignore.
          }
          this.sessions.delete(key);
        }
      }
    }, 30_000);
  }

  private stopCleanupInterval(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  private capture(meetingId: string, event: string, properties?: Record<string, unknown>): void {
    const mergedContext = { meetingId, provider: 'xai', event, ...properties };

    if (this.analytics.isEnabled()) {
      this.analytics.captureEvent(
        event,
        {
          distinctId: 'system',
          traceId: meetingId,
          properties: { meetingId, provider: 'xai' },
        },
        properties,
      );
    }

    const isErrorEvent =
      event.includes('error') || event.includes('failed') || event.includes('rejected');
    const message = `[xai] ${event}`;
    if (isErrorEvent) {
      this.posthogLogs.error(message, mergedContext);
    } else {
      this.posthogLogs.info(message, mergedContext);
    }
  }
}
