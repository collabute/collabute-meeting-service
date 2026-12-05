import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { eq } from 'drizzle-orm';
import WebSocket from 'ws';
import { PosthogAnalyticsService, PosthogLogsService } from '../ai';
import { RoomAudioRecorderService } from '../audio/room-audio-recorder.service';
import { DrizzleService, meetingParticipants, meetings, organizations } from '../database';
import {
  BROWSER_SPEAKER_ATTRIBUTION,
  type BrowserSpeakerAttribution,
} from '../speaker-attribution/browser-speaker-attribution.types';
import { TranscriptStoreService } from '../transcript-store';
import { AudioClock } from './audio-clock';
import { outboundWebSocketOptions } from './outbound-tls';
import type {
  AudioChunkPayload,
  LiveTranscriptChunk,
  LiveTranscriptionProvider,
  MeetingMode,
  RealtimeTranscriptCallback,
  RealtimeTranscriptPayload,
  RealtimeTranscriptPersistenceFence,
  SpeakerLabel,
} from './transcription.types';

const DEFAULT_WEBSOCKET_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const DEFAULT_MODEL = 'stt-rt-v5';
const SOCKET_OPEN_TIMEOUT_MS = 10_000;
const FINALIZE_TIMEOUT_MS = 3_000;
const FINISHED_TIMEOUT_MS = 5_000;
const KEEPALIVE_AFTER_MS = 10_000;
const KEEPALIVE_CHECK_MS = 5_000;
const STALE_SESSION_MS = 5 * 60_000;
const ROTATE_AFTER_MS = 4 * 60 * 60_000 + 55 * 60_000;
const RECOVERY_BUFFER_MS = 60_000;
const RECOVERY_OVERLAP_MS = 1_000;
const MAX_RECONNECT_ATTEMPTS = 8;

export interface SonioxToken {
  text: string;
  start_ms?: number;
  end_ms?: number;
  confidence?: number;
  is_final: boolean;
  speaker?: string;
  language?: string;
  source_language?: string;
  translation_status?: string;
}

export interface SonioxResponse {
  tokens?: SonioxToken[];
  final_audio_proc_ms?: number;
  total_audio_proc_ms?: number;
  finished?: boolean;
  error_code?: number;
  error_type?: string;
  error_message?: string;
  more_info?: string;
  request_id?: string;
}

export interface SonioxContext {
  general: Array<{ key: string; value: string }>;
  text?: string;
  terms?: string[];
}

export interface SonioxSessionConfig {
  api_key: string;
  model: string;
  audio_format: 'pcm_s16le';
  sample_rate: number;
  num_channels: number;
  language_hints: string[];
  language_hints_strict: false;
  enable_language_identification: true;
  enable_speaker_diarization: true;
  enable_endpoint_detection: true;
  client_reference_id: string;
  context?: SonioxContext;
}

interface BufferedFrame {
  buffer: Buffer;
  startAudioMs: number;
  endAudioMs: number;
}

interface PendingSegment {
  text: string;
  speakerKey: string;
  speaker: SpeakerLabel;
  startTime: number;
  endTime: number;
  confidenceTotal: number;
  confidenceCount: number;
  languages: Map<string, number>;
}

interface RecentSegment {
  normalized: string;
  startTime: number;
  endTime: number;
}

interface SonioxMeetingContext {
  value?: SonioxContext;
  expiresAt: number;
}

interface SonioxSession {
  meetingId: string;
  generation: number;
  source: 'system' | 'microphone';
  sampleRate: number;
  channels: number;
  languageHints: string[];
  context?: SonioxContext;
  ws: WebSocket | null;
  reconnecting: Promise<void> | null;
  reconnectAttempts: number;
  connectionEpoch: number;
  connectionBaseAudioMs: number;
  /** Maps audio sent in this session (frames' audio ms) to capture time. */
  clock: AudioClock;
  openedAt: number;
  lastActivityAt: number;
  audioSentMs: number;
  finalAudioProcMs: number;
  frames: BufferedFrame[];
  pending: PendingSegment | null;
  /**
   * Id of the line now showing interim text. The final segment that settles
   * it reuses the id, so clients replace the line in place.
   */
  liveLineId: string | null;
  /** Text and speaker last sent on liveLineId, so unchanged interims aren't resent. */
  lastInterimKey: string | null;
  recentSegments: RecentSegment[];
  finalTokenKeys: Set<string>;
  speakerIndexes: Map<string, number>;
  processingTail: Promise<void>;
  pendingStores: Set<Promise<void>>;
  closeRequested: boolean;
  hasAcceptedAudio: boolean;
  terminalError: Error | null;
  firstFinalAt: number | null;
  lastProgressTelemetryAt: number;
  resolveFinalize: (() => void) | null;
  resolveFinished: (() => void) | null;
}

export function decodeFloat32AudioChunk(chunk: AudioChunkPayload): Buffer {
  const float32Buffer = Buffer.from(chunk.data, 'base64');
  const expectedBytes = chunk.samples * chunk.channels * Float32Array.BYTES_PER_ELEMENT;
  if (float32Buffer.length !== expectedBytes) {
    throw new Error(
      `Float32 audio byte length mismatch: expected ${expectedBytes}, received ${float32Buffer.length}`,
    );
  }
  if (float32Buffer.byteOffset % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new Error('Float32 audio buffer is not aligned');
  }

  const samples = new Float32Array(
    float32Buffer.buffer,
    float32Buffer.byteOffset,
    float32Buffer.length / Float32Array.BYTES_PER_ELEMENT,
  );
  const pcm = Buffer.allocUnsafe(samples.length * Int16Array.BYTES_PER_ELEMENT);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    pcm.writeInt16LE(Math.round(sample * 32767), index * Int16Array.BYTES_PER_ELEMENT);
  }
  return pcm;
}

export function buildSonioxSessionConfig(input: {
  apiKey: string;
  model: string;
  sampleRate: number;
  channels: number;
  languageHints?: string[];
  clientReferenceId: string;
  context?: SonioxContext;
}): SonioxSessionConfig {
  return {
    api_key: input.apiKey,
    model: input.model,
    audio_format: 'pcm_s16le',
    sample_rate: input.sampleRate,
    num_channels: input.channels,
    language_hints: [...new Set(input.languageHints ?? ['fa', 'en'])],
    language_hints_strict: false,
    enable_language_identification: true,
    enable_speaker_diarization: true,
    enable_endpoint_detection: true,
    client_reference_id: input.clientReferenceId,
    ...(input.context ? { context: input.context } : {}),
  };
}

export function isRetryableSonioxError(response: SonioxResponse): boolean {
  return (
    response.error_code === 429 ||
    response.error_code === 500 ||
    response.error_code === 503 ||
    response.error_type === 'limit_exceeded' ||
    response.error_type === 'request_timeout' ||
    response.error_type === 'max_duration_reached' ||
    response.error_type === 'internal_error' ||
    response.error_type === 'service_unavailable'
  );
}

@Injectable()
export class SonioxRealtimeTranscriptionService
  implements LiveTranscriptionProvider, OnModuleDestroy
{
  readonly providerName = 'soniox' as const;
  private readonly logger = new Logger(SonioxRealtimeTranscriptionService.name);
  private readonly apiKey: string | null;
  private readonly model: string;
  private readonly websocketUrl: string;
  private readonly sessions = new Map<string, SonioxSession>();
  private readonly sessionStarts = new Map<string, Promise<SonioxSession>>();
  private readonly callbacks = new Map<string, RealtimeTranscriptCallback>();
  private readonly persistenceFences = new Map<string, RealtimeTranscriptPersistenceFence>();
  private readonly meetingModes = new Map<string, MeetingMode>();
  private readonly meetingContexts = new Map<string, SonioxMeetingContext>();
  private readonly speakerCounters = new Map<string, number>();
  private maintenanceInterval: NodeJS.Timeout | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly drizzle: DrizzleService,
    private readonly analytics: PosthogAnalyticsService,
    private readonly posthogLogs: PosthogLogsService,
    @Optional()
    @Inject(BROWSER_SPEAKER_ATTRIBUTION)
    private readonly browserSpeakerAttribution?: BrowserSpeakerAttribution,
    @Optional()
    private readonly roomAudio?: RoomAudioRecorderService,
  ) {
    this.apiKey = this.configService.get<string>('SONIOX_API_KEY')?.trim() || null;
    this.model = this.configService.get<string>('SONIOX_STT_MODEL')?.trim() || DEFAULT_MODEL;
    this.websocketUrl =
      this.configService.get<string>('SONIOX_STT_WEBSOCKET_URL')?.trim() || DEFAULT_WEBSOCKET_URL;
    if (!this.apiKey) {
      this.logger.warn('SONIOX_API_KEY not configured - Soniox transcription disabled');
      return;
    }
    this.maintenanceInterval = setInterval(() => this.maintainSessions(), KEEPALIVE_CHECK_MS);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.maintenanceInterval) clearInterval(this.maintenanceInterval);
    this.maintenanceInterval = null;
    await Promise.all(
      [...this.sessions.values()].map((session) =>
        this.gracefullyCloseSession(session.meetingId, session.source, session.generation),
      ),
    );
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
    const captureKey = this.captureKey(meetingId, generation);
    this.callbacks.set(captureKey, callback);
    if (generation > 0) {
      this.persistenceFences.set(captureKey, persistenceFence ?? (async () => false));
    }
  }

  unregisterCallback(meetingId: string, generation = 0): void {
    const captureKey = this.captureKey(meetingId, generation);
    this.callbacks.delete(captureKey);
    this.persistenceFences.delete(captureKey);
  }

  hasCallback(meetingId: string, generation = 0): boolean {
    return this.callbacks.has(this.captureKey(meetingId, generation));
  }

  setMeetingMode(meetingId: string, mode: MeetingMode, generation = 0): void {
    this.meetingModes.set(this.captureKey(meetingId, generation), mode);
  }

  getMeetingMode(meetingId: string, generation = 0): MeetingMode {
    return this.meetingModes.get(this.captureKey(meetingId, generation)) ?? 'STANDARD';
  }

  async processAudioChunk(chunk: AudioChunkPayload): Promise<void> {
    if (!this.apiKey) throw new Error('Soniox not available');
    const generation = chunk.captureGeneration ?? 0;
    if (
      this.getMeetingMode(chunk.meetingId, generation) === 'MEETING_ROOM' &&
      chunk.source === 'system'
    ) {
      return;
    }

    let session = await this.getOrCreateSession(chunk);
    if (Date.now() - session.openedAt >= ROTATE_AFTER_MS) {
      await this.gracefullyCloseSession(chunk.meetingId, chunk.source, generation);
      session = await this.getOrCreateSession(chunk);
      this.capture(chunk.meetingId, 'soniox_session_rotated', { source: chunk.source });
    }
    if (session.sampleRate !== chunk.sampleRate || session.channels !== chunk.channels) {
      throw new Error('Soniox audio format changed mid-session');
    }
    if (session.terminalError) throw session.terminalError;

    const pcm = decodeFloat32AudioChunk(chunk);
    const durationMs = (chunk.samples / chunk.sampleRate) * 1000;
    const frame: BufferedFrame = {
      buffer: pcm,
      startAudioMs: session.audioSentMs,
      endAudioMs: session.audioSentMs + durationMs,
    };
    session.audioSentMs = frame.endAudioMs;
    session.clock.append(frame.startAudioMs, frame.endAudioMs, chunk.timestamp);
    session.frames.push(frame);
    this.keepRoomAudio(session, chunk, frame);
    this.enforceRecoveryBuffer(session);
    session.lastActivityAt = Date.now();

    if (session.reconnecting) {
      await session.reconnecting;
      if (session.terminalError) throw session.terminalError;
      return;
    }
    if (!session.ws || session.ws.readyState !== WebSocket.OPEN) {
      await this.ensureReconnect(session);
      return;
    }

    try {
      session.ws.send(pcm);
      session.hasAcceptedAudio = true;
    } catch {
      await this.ensureReconnect(session);
      if (session.terminalError) throw session.terminalError;
    }
  }

  /**
   * Keeps meeting-room mic audio for the end-of-meeting speaker pass, timed
   * on the session's audio clock, which is how its transcript lines are timed.
   */
  private keepRoomAudio(
    session: SonioxSession,
    chunk: AudioChunkPayload,
    frame: BufferedFrame,
  ): void {
    if (!this.roomAudio?.isEnabled()) return;
    if (session.source !== 'microphone') return;
    if (this.getMeetingMode(session.meetingId, session.generation) !== 'MEETING_ROOM') return;
    if (chunk.sampleRate !== 16_000 || chunk.channels !== 1) return;
    const timelineMs = session.clock.toEpochMs(frame.startAudioMs);
    if (timelineMs === null) return;
    this.roomAudio.append(session.meetingId, timelineMs, frame.buffer);
  }

  closeSession(meetingId: string, source: 'system' | 'microphone', generation = 0): void {
    void this.gracefullyCloseSession(meetingId, source, generation);
  }

  async closeAllSessions(meetingId: string, generation = 0): Promise<void> {
    await Promise.all([
      this.gracefullyCloseSession(meetingId, 'system', generation),
      this.gracefullyCloseSession(meetingId, 'microphone', generation),
    ]);
    this.unregisterCallback(meetingId, generation);
    const captureKey = this.captureKey(meetingId, generation);
    this.meetingModes.delete(captureKey);
    this.meetingContexts.delete(captureKey);
    this.speakerCounters.delete(captureKey);
  }

  private async getOrCreateSession(chunk: AudioChunkPayload): Promise<SonioxSession> {
    const generation = chunk.captureGeneration ?? 0;
    const key = this.sessionKey(chunk.meetingId, chunk.source, generation);
    const existing = this.sessions.get(key);
    if (existing) return existing;

    let pending = this.sessionStarts.get(key);
    if (!pending) {
      pending = this.createSession(chunk);
      this.sessionStarts.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      this.sessionStarts.delete(key);
    }
  }

  private async createSession(chunk: AudioChunkPayload): Promise<SonioxSession> {
    const generation = chunk.captureGeneration ?? 0;
    const context = await this.getMeetingContext(chunk.meetingId, generation);
    const session: SonioxSession = {
      meetingId: chunk.meetingId,
      generation,
      source: chunk.source,
      sampleRate: chunk.sampleRate,
      channels: chunk.channels,
      languageHints: chunk.transcriptionLanguageHints?.length
        ? chunk.transcriptionLanguageHints
        : ['fa', 'en'],
      context,
      ws: null,
      reconnecting: null,
      reconnectAttempts: 0,
      connectionEpoch: 0,
      connectionBaseAudioMs: 0,
      clock: new AudioClock(),
      openedAt: Date.now(),
      lastActivityAt: Date.now(),
      audioSentMs: 0,
      finalAudioProcMs: 0,
      frames: [],
      pending: null,
      liveLineId: null,
      lastInterimKey: null,
      recentSegments: [],
      finalTokenKeys: new Set(),
      speakerIndexes: new Map(),
      processingTail: Promise.resolve(),
      pendingStores: new Set(),
      closeRequested: false,
      hasAcceptedAudio: false,
      terminalError: null,
      firstFinalAt: null,
      lastProgressTelemetryAt: 0,
      resolveFinalize: null,
      resolveFinished: null,
    };

    try {
      const connectionStartedAt = Date.now();
      await this.openSocket(session);
      this.sessions.set(this.sessionKey(chunk.meetingId, chunk.source, generation), session);
      this.capture(chunk.meetingId, 'soniox_session_opened', {
        source: chunk.source,
        model: this.model,
        sampleRate: chunk.sampleRate,
        channels: chunk.channels,
        languageHints: session.languageHints,
        connectionLatencyMs: Date.now() - connectionStartedAt,
      });
      return session;
    } catch (error) {
      this.safeClose(session.ws);
      const message = error instanceof Error ? error.message : String(error);
      this.capture(chunk.meetingId, 'soniox_session_create_failed', {
        source: chunk.source,
        error: message,
      });
      throw error;
    }
  }

  private openSocket(session: SonioxSession): Promise<void> {
    if (!this.apiKey) return Promise.reject(new Error('Soniox not available'));
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.websocketUrl, outboundWebSocketOptions());
      session.ws = socket;
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) {
          this.safeClose(socket);
          reject(error);
          return;
        }
        resolve();
      };
      const timeout = setTimeout(
        () => finish(new Error('Soniox WebSocket open timed out')),
        SOCKET_OPEN_TIMEOUT_MS,
      );

      socket.on('open', () => {
        try {
          socket.send(
            JSON.stringify(
              buildSonioxSessionConfig({
                apiKey: this.apiKey!,
                model: this.model,
                sampleRate: session.sampleRate,
                channels: session.channels,
                languageHints: session.languageHints,
                clientReferenceId: this.clientReferenceId(session),
                context: session.context,
              }),
            ),
          );
          session.openedAt = Date.now();
          session.lastActivityAt = Date.now();
          finish();
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
      socket.on('message', (data: WebSocket.RawData) => this.onMessage(session, socket, data));
      socket.on('error', (error: Error) => {
        if (!settled) {
          finish(error);
          return;
        }
        this.capture(session.meetingId, 'soniox_socket_error', {
          source: session.source,
          error: error.message,
        });
      });
      socket.on('close', (code: number) => {
        if (session.ws !== socket) return;
        session.ws = null;
        if (!settled) finish(new Error(`Soniox WebSocket closed during setup (${code})`));
        if (!session.closeRequested && session.hasAcceptedAudio && !session.terminalError) {
          void this.ensureReconnect(session);
        }
      });
    });
  }

  private onMessage(session: SonioxSession, socket: WebSocket, data: WebSocket.RawData): void {
    if (session.ws !== socket) return;
    const text =
      typeof data === 'string'
        ? data
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8');
    let response: SonioxResponse;
    try {
      response = JSON.parse(text) as SonioxResponse;
    } catch {
      this.logger.warn('Soniox returned a non-JSON message');
      return;
    }
    session.processingTail = session.processingTail
      .then(() => this.processResponse(session, response))
      .catch((error: unknown) => {
        this.logger.error(
          `Failed to process Soniox response for ${session.meetingId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }

  private async processResponse(session: SonioxSession, response: SonioxResponse): Promise<void> {
    if (response.error_type || response.error_code) {
      this.handleProviderError(session, response);
      return;
    }

    if (typeof response.final_audio_proc_ms === 'number') {
      session.finalAudioProcMs = Math.max(
        session.finalAudioProcMs,
        session.connectionBaseAudioMs + response.final_audio_proc_ms,
      );
      this.pruneAcknowledgedFrames(session);
    }
    if (
      typeof response.total_audio_proc_ms === 'number' &&
      Date.now() - session.lastProgressTelemetryAt >= 1_000
    ) {
      session.lastProgressTelemetryAt = Date.now();
      const totalAudioProcMs = session.connectionBaseAudioMs + response.total_audio_proc_ms;
      this.capture(session.meetingId, 'soniox_audio_progress', {
        source: session.source,
        finalAudioProcMs: session.finalAudioProcMs,
        totalAudioProcMs,
        processedAudioLagMs: Math.max(0, session.audioSentMs - totalAudioProcMs),
      });
    }

    const interimTokens: SonioxToken[] = [];
    for (const token of response.tokens ?? []) {
      if (token.translation_status === 'translation') continue;
      if (!token.is_final) {
        interimTokens.push(token);
        continue;
      }
      if (token.text === '<end>' || token.text === '<fin>') {
        await this.flushPendingSegment(session);
        if (token.text === '<fin>') {
          session.resolveFinalize?.();
          session.resolveFinalize = null;
        }
        continue;
      }
      await this.appendFinalToken(session, token);
    }

    if (response.finished) {
      await this.flushPendingSegment(session);
      session.resolveFinished?.();
      session.resolveFinished = null;
      return;
    }
    this.emitInterim(session, interimTokens);
  }

  /**
   * Shows the words heard so far in the current segment (final tokens not yet
   * flushed plus Soniox's tentative ones) as one interim line. Never stored.
   */
  private emitInterim(session: SonioxSession, interimTokens: SonioxToken[]): void {
    const tentative = interimTokens
      .filter((token) => token.text !== '<end>' && token.text !== '<fin>')
      .map((token) => token.text)
      .join('');
    const text = `${session.pending?.text ?? ''}${tentative}`.trim();
    if (!text) return;
    const callback = this.callbacks.get(this.captureKey(session.meetingId, session.generation));
    if (!callback) return;

    const first = session.pending ? null : interimTokens.find((token) => token.text.trim());
    const toSeconds = (ms: number) => this.toEpochSeconds(session, ms);
    const lastMs = interimTokens.reduce(
      (latest, token) => Math.max(latest, token.end_ms ?? token.start_ms ?? 0),
      0,
    );
    const startTime =
      session.pending?.startTime ?? toSeconds(first?.start_ms ?? first?.end_ms ?? lastMs);
    const endTime = Math.max(session.pending?.endTime ?? startTime, toSeconds(lastMs), startTime);

    const speaker = session.pending?.speaker ?? this.peekSpeakerLabel(session, first?.speaker);
    session.liveLineId ??= createId();
    const key = `${session.liveLineId}\u0000${speaker}\u0000${text}`;
    if (key === session.lastInterimKey) return;
    session.lastInterimKey = key;
    callback({
      id: session.liveLineId,
      meetingId: session.meetingId,
      text,
      speaker,
      startTime,
      endTime,
      confidence: 0,
      isFinal: false,
      source: session.source,
    });
  }

  /** Settles an interim line with no text, which clients take as "remove it". */
  private clearLiveLine(session: SonioxSession): void {
    const id = session.liveLineId;
    session.liveLineId = null;
    if (!id) return;
    const now = this.toEpochSeconds(session, 0);
    this.callbacks.get(this.captureKey(session.meetingId, session.generation))?.({
      id,
      meetingId: session.meetingId,
      text: '',
      speaker: session.source === 'microphone' ? 'me' : 'unknown',
      startTime: now,
      endTime: now,
      confidence: 0,
      isFinal: true,
      source: session.source,
    });
  }

  private async appendFinalToken(session: SonioxSession, token: SonioxToken): Promise<void> {
    const tokenKey = [
      session.connectionEpoch,
      token.start_ms ?? '',
      token.end_ms ?? '',
      token.speaker ?? '',
      token.text,
    ].join(':');
    if (session.finalTokenKeys.has(tokenKey)) return;
    session.finalTokenKeys.add(tokenKey);

    const speakerKey = this.logicalSpeakerKey(session, token.speaker);
    if (session.pending && session.pending.speakerKey !== speakerKey) {
      await this.flushPendingSegment(session);
    }
    const startMs = token.start_ms ?? token.end_ms ?? 0;
    const endMs = token.end_ms ?? startMs;
    const startTime = this.toEpochSeconds(session, startMs);
    const endTime = this.toEpochSeconds(session, endMs);
    if (!session.pending) {
      session.pending = {
        text: '',
        speakerKey,
        speaker: await this.resolveSpeakerLabel(session, token.speaker),
        startTime,
        endTime,
        confidenceTotal: 0,
        confidenceCount: 0,
        languages: new Map(),
      };
    }
    session.pending.text += token.text;
    session.pending.endTime = Math.max(session.pending.endTime, endTime);
    if (typeof token.confidence === 'number') {
      session.pending.confidenceTotal += token.confidence;
      session.pending.confidenceCount += 1;
    }
    if (token.language) {
      session.pending.languages.set(
        token.language,
        (session.pending.languages.get(token.language) ?? 0) + 1,
      );
    }
  }

  private async flushPendingSegment(session: SonioxSession): Promise<void> {
    const segment = session.pending;
    session.pending = null;
    const text = segment?.text.trim();
    if (!segment || !text) {
      // Nothing settled, so tentative words shown as interim text were dropped.
      this.clearLiveLine(session);
      return;
    }
    const normalized = this.normalize(text);
    if (
      session.recentSegments.some(
        (recent) =>
          recent.normalized === normalized &&
          Math.abs(recent.startTime - segment.startTime) <= 1.5 &&
          Math.abs(recent.endTime - segment.endTime) <= 1.5,
      )
    ) {
      this.capture(session.meetingId, 'soniox_replay_duplicate_suppressed', {
        source: session.source,
      });
      this.clearLiveLine(session);
      return;
    }
    session.recentSegments.push({
      normalized,
      startTime: segment.startTime,
      endTime: segment.endTime,
    });
    session.recentSegments = session.recentSegments.slice(-200);

    const language = this.dominantLanguage(segment.languages);
    const payload: RealtimeTranscriptPayload = {
      id: session.liveLineId ?? createId(),
      meetingId: session.meetingId,
      text,
      speaker: segment.speaker,
      startTime: segment.startTime,
      endTime: segment.endTime,
      confidence:
        segment.confidenceCount > 0 ? segment.confidenceTotal / segment.confidenceCount : 0,
      isFinal: true,
      source: session.source,
    };
    session.liveLineId = null;
    const speakerName = await this.browserSpeakerAttribution?.resolveLiveSpeakerName({
      meetingId: session.meetingId,
      startTime: payload.startTime,
      endTime: payload.endTime,
      source: session.source,
      speaker: payload.speaker,
    });
    if (speakerName) {
      payload.speakerDisplayName = speakerName.name;
      if (speakerName.override) payload.speakerNameOverride = true;
    }

    if (!session.firstFinalAt) {
      session.firstFinalAt = Date.now();
      this.capture(session.meetingId, 'soniox_first_final', {
        source: session.source,
        latencyMs: session.firstFinalAt - session.openedAt,
      });
    }
    this.capture(session.meetingId, 'soniox_transcript_final', {
      source: session.source,
      speaker: payload.speaker,
      confidence: payload.confidence,
      language,
      speakerCount: session.speakerIndexes.size,
      durationMs: Math.max(0, (payload.endTime - payload.startTime) * 1000),
    });

    this.callbacks.get(this.captureKey(session.meetingId, session.generation))?.(payload);
    const store = this.storeTranscriptIfCurrent(
      {
        ...payload,
        timestamp: Date.now(),
      },
      session.generation,
      language,
    );
    session.pendingStores.add(store);
    void store.finally(() => session.pendingStores.delete(store));
  }

  /** Wall-clock seconds of a time Soniox reports on the session's current connection. */
  private toEpochSeconds(session: SonioxSession, connectionMs: number): number {
    return (
      (session.clock.toEpochMs(session.connectionBaseAudioMs + connectionMs) ?? Date.now()) / 1000
    );
  }

  private logicalSpeakerKey(session: SonioxSession, rawSpeaker?: string): string {
    const mode = this.getMeetingMode(session.meetingId, session.generation);
    if (session.source === 'microphone' && mode !== 'MEETING_ROOM') return 'me';
    return rawSpeaker ? `${session.connectionEpoch}:${rawSpeaker}` : 'room';
  }

  /** The label a voice already has, without giving a new voice a number. */
  private peekSpeakerLabel(session: SonioxSession, rawSpeaker?: string): SpeakerLabel {
    const mode = this.getMeetingMode(session.meetingId, session.generation);
    if (session.source === 'microphone' && mode !== 'MEETING_ROOM') return 'me';
    const index = rawSpeaker
      ? session.speakerIndexes.get(`${session.connectionEpoch}:${rawSpeaker}`)
      : undefined;
    if (index !== undefined) return `them-${index}`;
    return mode === 'MEETING_ROOM' ? 'room' : 'unknown';
  }

  /**
   * Gives each voice a label, looking each raw speaker up once per connection.
   * Meeting-room microphone voices are numbered by the meeting's shared Redis
   * counter: live names are stored by label for the whole meeting, so a
   * number handed out again after a reconnect to another instance or a new
   * generation would pass an earlier voice's name to someone else. Without
   * the counter the voice stays 'room' rather than risk a wrong name.
   */
  private async resolveSpeakerLabel(
    session: SonioxSession,
    rawSpeaker?: string,
  ): Promise<SpeakerLabel> {
    const mode = this.getMeetingMode(session.meetingId, session.generation);
    if (session.source === 'microphone' && mode !== 'MEETING_ROOM') return 'me';
    if (!rawSpeaker) return mode === 'MEETING_ROOM' ? 'room' : 'unknown';
    const speakerKey = `${session.connectionEpoch}:${rawSpeaker}`;
    const existing = session.speakerIndexes.get(speakerKey);
    if (existing !== undefined) return `them-${existing}`;
    let index: number;
    if (mode === 'MEETING_ROOM' && session.source === 'microphone') {
      const shared = await this.transcriptStore.nextRoomSpeakerIndex(session.meetingId);
      if (shared === null) return 'room';
      index = shared;
    } else {
      const captureKey = this.captureKey(session.meetingId, session.generation);
      index = this.speakerCounters.get(captureKey) ?? 0;
      this.speakerCounters.set(captureKey, index + 1);
    }
    session.speakerIndexes.set(speakerKey, index);
    return `them-${index}`;
  }

  private handleProviderError(session: SonioxSession, response: SonioxResponse): void {
    const message = response.error_message || response.error_type || 'Soniox provider error';
    const retryable = isRetryableSonioxError(response);
    this.capture(session.meetingId, 'soniox_provider_error', {
      source: session.source,
      errorCode: response.error_code,
      errorType: response.error_type,
      requestId: response.request_id,
      retryable,
    });
    if (!retryable) {
      session.terminalError = new Error(message);
      this.safeClose(session.ws);
      return;
    }
    this.safeClose(session.ws);
  }

  private ensureReconnect(session: SonioxSession): Promise<void> {
    if (session.terminalError) return Promise.reject(session.terminalError);
    if (session.reconnecting) return session.reconnecting;
    const operation = this.reconnect(session).finally(() => {
      session.reconnecting = null;
    });
    session.reconnecting = operation;
    return operation;
  }

  private async reconnect(session: SonioxSession): Promise<void> {
    await this.flushPendingSegment(session);
    while (
      !session.closeRequested &&
      !session.terminalError &&
      session.reconnectAttempts < MAX_RECONNECT_ATTEMPTS
    ) {
      const attempt = session.reconnectAttempts;
      session.reconnectAttempts += 1;
      if (attempt > 0) {
        const delay = Math.min(250 * 2 ** (attempt - 1), 5_000);
        await new Promise((resolve) =>
          setTimeout(resolve, delay + Math.floor(Math.random() * 100)),
        );
      }
      const replayStart = Math.max(0, session.finalAudioProcMs - RECOVERY_OVERLAP_MS);
      const replayFramesAtStart = session.frames.filter((frame) => frame.endAudioMs > replayStart);
      session.connectionEpoch += 1;
      session.connectionBaseAudioMs = replayFramesAtStart[0]?.startAudioMs ?? session.audioSentMs;
      try {
        await this.openSocket(session);
        const replayFrames = session.frames.filter((frame) => frame.endAudioMs > replayStart);
        for (const frame of replayFrames) {
          session.ws?.send(frame.buffer);
        }
        session.hasAcceptedAudio = replayFrames.length > 0 || session.hasAcceptedAudio;
        session.reconnectAttempts = 0;
        this.capture(session.meetingId, 'soniox_session_reconnected', {
          source: session.source,
          replayFrames: replayFrames.length,
          replayMs: Math.max(0, session.audioSentMs - session.connectionBaseAudioMs),
        });
        return;
      } catch (error) {
        this.safeClose(session.ws);
        this.capture(session.meetingId, 'soniox_reconnect_failed', {
          source: session.source,
          attempt: session.reconnectAttempts,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (session.closeRequested) return;
    const error = new Error('Soniox reconnect attempts exhausted');
    session.terminalError = error;
    throw error;
  }

  private async gracefullyCloseSession(
    meetingId: string,
    source: 'system' | 'microphone',
    generation = 0,
  ): Promise<void> {
    const key = this.sessionKey(meetingId, source, generation);
    const session =
      this.sessions.get(key) ?? (await this.sessionStarts.get(key)?.catch(() => undefined));
    if (!session || session.closeRequested) return;
    session.closeRequested = true;
    try {
      await session.reconnecting?.catch(() => undefined);
      if (session.ws?.readyState === WebSocket.OPEN) {
        const finalized = this.waitForSignal(session, 'finalize', FINALIZE_TIMEOUT_MS);
        session.ws.send(JSON.stringify({ type: 'finalize' }));
        await finalized;
        const finished = this.waitForSignal(session, 'finished', FINISHED_TIMEOUT_MS);
        // Soniox accepts an empty binary or text frame as end-of-stream. The
        // Node `ws` client does not reliably transmit a zero-length Buffer to
        // the live endpoint, while an empty text frame completes immediately.
        session.ws.send('');
        await finished;
      }
      await session.processingTail;
      await this.flushPendingSegment(session);
      if (session.pendingStores.size > 0) {
        await Promise.all([...session.pendingStores]);
      }
      this.capture(meetingId, 'soniox_session_closed_gracefully', { source });
    } catch (error) {
      this.capture(meetingId, 'soniox_session_close_failed', {
        source,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.safeClose(session.ws);
      this.sessions.delete(key);
      if (source === 'microphone') await this.roomAudio?.flush(meetingId);
    }
  }

  private waitForSignal(
    session: SonioxSession,
    signal: 'finalize' | 'finished',
    timeoutMs: number,
  ): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      if (signal === 'finalize') session.resolveFinalize = done;
      else session.resolveFinished = done;
    });
  }

  private maintainSessions(): void {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (
        session.ws?.readyState === WebSocket.OPEN &&
        now - session.lastActivityAt >= KEEPALIVE_AFTER_MS
      ) {
        try {
          session.ws.send(JSON.stringify({ type: 'keepalive' }));
          session.lastActivityAt = now;
          this.capture(session.meetingId, 'soniox_keepalive_sent', { source: session.source });
        } catch {
          void this.ensureReconnect(session);
        }
      }
      if (now - session.lastActivityAt >= STALE_SESSION_MS) {
        void this.gracefullyCloseSession(session.meetingId, session.source, session.generation);
      }
    }
  }

  private enforceRecoveryBuffer(session: SonioxSession): void {
    const cutoff = session.audioSentMs - RECOVERY_BUFFER_MS;
    const firstUnacknowledged = session.frames.find(
      (frame) => frame.endAudioMs > session.finalAudioProcMs,
    );
    if (firstUnacknowledged && firstUnacknowledged.startAudioMs < cutoff) {
      throw new Error('Soniox recovery buffer exceeded 60 seconds');
    }
    session.frames = session.frames.filter((frame) => frame.endAudioMs > cutoff);
  }

  private pruneAcknowledgedFrames(session: SonioxSession): void {
    const retainAfter = Math.max(0, session.finalAudioProcMs - RECOVERY_OVERLAP_MS);
    session.frames = session.frames.filter((frame) => frame.endAudioMs > retainAfter);
  }

  private async storeTranscriptIfCurrent(
    chunk: LiveTranscriptChunk,
    generation: number,
    language?: string,
  ): Promise<void> {
    if (generation > 0) {
      const fence = this.persistenceFences.get(this.captureKey(chunk.meetingId, generation));
      if (!fence || !(await fence())) return;
    }
    try {
      await this.transcriptStore.appendChunk({
        meetingId: chunk.meetingId,
        text: chunk.text,
        speaker: chunk.speaker,
        speakerDisplayName: chunk.speakerDisplayName,
        startTime: chunk.startTime,
        endTime: chunk.endTime,
        confidence: chunk.confidence,
        source: chunk.source,
        timestamp: chunk.timestamp,
        isFinal: chunk.isFinal,
        provider: 'soniox',
        model: this.model,
        providerModel: `soniox-${this.model}`,
        language,
      });
    } catch (error) {
      this.capture(chunk.meetingId, 'soniox_transcript_store_failed', {
        source: chunk.source,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async getMeetingContext(
    meetingId: string,
    generation: number,
  ): Promise<SonioxContext | undefined> {
    const captureKey = this.captureKey(meetingId, generation);
    const cached = this.meetingContexts.get(captureKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const [[meeting], participants] = await Promise.all([
        this.drizzle.db
          .select({
            title: meetings.title,
            organizationName: organizations.name,
          })
          .from(meetings)
          .leftJoin(organizations, eq(meetings.organizationId, organizations.id))
          .where(eq(meetings.id, meetingId))
          .limit(1),
        this.drizzle.db
          .select({ displayName: meetingParticipants.displayName })
          .from(meetingParticipants)
          .where(eq(meetingParticipants.meetingId, meetingId)),
      ]);
      const title = this.cleanContextValue(meeting?.title);
      const organizationName = this.cleanContextValue(meeting?.organizationName);
      const names = [
        ...new Set(
          participants
            .map((participant) => this.cleanContextValue(participant.displayName))
            .filter((value): value is string => Boolean(value)),
        ),
      ].slice(0, 30);
      const general = [
        { key: 'setting', value: 'Business meeting' },
        ...(title ? [{ key: 'topic', value: title }] : []),
        ...(organizationName ? [{ key: 'organization', value: organizationName }] : []),
        ...(names.length > 0
          ? [{ key: 'speakers', value: `${names.length} expected speakers: ${names.join(', ')}` }]
          : []),
      ];
      const terms = [...new Set([organizationName, ...names].filter(Boolean) as string[])];
      const text = title
        ? `This is a business meeting about ${title}${names.length ? ` with ${names.join(', ')}` : ''}.`
        : undefined;
      const context = this.limitContext({
        general,
        ...(text ? { text } : {}),
        ...(terms.length ? { terms } : {}),
      });
      this.meetingContexts.set(captureKey, { value: context, expiresAt: Date.now() + 60_000 });
      return context;
    } catch (error) {
      this.logger.warn(
        `Could not build Soniox meeting context: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.meetingContexts.set(captureKey, { value: undefined, expiresAt: Date.now() + 15_000 });
      return undefined;
    }
  }

  private cleanContextValue(value?: string | null): string | null {
    if (!value) return null;
    const cleaned = value
      .normalize('NFKC')
      .replace(/\bhttps?:\/\/\S+/giu, ' ')
      .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/giu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    return cleaned ? cleaned.slice(0, 500) : null;
  }

  private limitContext(context: SonioxContext): SonioxContext {
    const limited: SonioxContext = { general: [] };
    let remaining = 9_500;
    for (const item of context.general) {
      const value = item.value.slice(0, Math.max(0, remaining));
      if (!value) break;
      limited.general.push({ key: item.key, value });
      remaining -= item.key.length + value.length;
    }
    if (context.text && remaining > 0) {
      limited.text = context.text.slice(0, remaining);
      remaining -= limited.text.length;
    }
    if (context.terms && remaining > 0) {
      limited.terms = [];
      for (const term of context.terms) {
        if (term.length > remaining) break;
        limited.terms.push(term);
        remaining -= term.length;
      }
    }
    return limited;
  }

  private dominantLanguage(languages: Map<string, number>): string | undefined {
    let dominant: string | undefined;
    let max = 0;
    for (const [language, count] of languages) {
      if (count > max) {
        dominant = language;
        max = count;
      }
    }
    return dominant;
  }

  private clientReferenceId(session: SonioxSession): string {
    const hash = createHash('sha256')
      .update(`${session.meetingId}:${session.generation}`)
      .digest('hex')
      .slice(0, 32);
    return `${hash}:g${session.generation}:${session.source}`;
  }

  private normalize(text: string): string {
    return text
      .toLocaleLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  }

  private safeClose(socket: WebSocket | null): void {
    try {
      if (socket?.readyState === WebSocket.CONNECTING) {
        socket.terminate();
      } else {
        socket?.close();
      }
    } catch {
      // Best effort.
    }
  }

  private capture(meetingId: string, event: string, properties?: Record<string, unknown>): void {
    const context = { meetingId, provider: 'soniox', model: this.model, event, ...properties };
    if (this.analytics.isEnabled()) {
      this.analytics.captureEvent(
        event,
        {
          distinctId: 'system',
          traceId: meetingId,
          properties: { meetingId, provider: 'soniox', model: this.model },
        },
        properties,
      );
    }
    if (event.includes('error') || event.includes('failed') || event.includes('exhausted')) {
      this.posthogLogs.error(`[soniox] ${event}`, context);
    } else {
      this.posthogLogs.info(`[soniox] ${event}`, context);
    }
  }

  private captureKey(meetingId: string, generation: number): string {
    return `${meetingId}:g${generation}`;
  }

  private sessionKey(
    meetingId: string,
    source: 'system' | 'microphone',
    generation: number,
  ): string {
    return `${this.captureKey(meetingId, generation)}:${source}`;
  }
}
