import { DeepgramClient } from '@deepgram/sdk';
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { TranscriptStoreService } from '../transcript-store';
import { PosthogAnalyticsService, PosthogLogsService } from '../ai';
import { DEEPGRAM_STREAMING_DIARIZATION_QUERY } from './deepgram-diarization-options';
import { installDeepgramWebSocketGroups } from './outbound-tls';
import { RoomAudioRecorderService } from '../audio/room-audio-recorder.service';
import { AudioClock } from './audio-clock';
import {
  resolveDominantSpeaker,
  splitConsecutiveDiarizedWords,
} from './realtime-transcription.util';
import type {
  AudioChunkPayload,
  LiveTranscriptChunk,
  RealtimeTranscriptPersistenceFence,
  RealtimeTranscriptPayload,
  SpeakerLabel,
} from './transcription.types';
import type { MeetingMode } from '../database/schema/enums';
import {
  BROWSER_SPEAKER_ATTRIBUTION,
  type BrowserSpeakerAttribution,
} from '../speaker-attribution/browser-speaker-attribution.types';

type DeepgramListenSocket = Awaited<ReturnType<DeepgramClient['listen']['v1']['connect']>>;

/**
 * How long to wait for Deepgram to flush and close the socket after a
 * CloseStream before we force a hard close. Deepgram returns the final
 * Results almost immediately on CloseStream; this is a safety net.
 */
const GRACEFUL_CLOSE_TIMEOUT_MS = 2000;

interface LiveSession {
  meetingId: string;
  generation: number;
  connection: DeepgramListenSocket;
  source: 'system' | 'microphone';
  language: 'fa' | 'multi';
  /** Maps Deepgram's result times (audio sent on this socket) to capture time. */
  clock: AudioClock;
  lastActivityAt: number;
  processingTail: Promise<void>;
  /** Deepgram's speaker number on this socket -> the voice's index for the meeting. */
  speakerIndexes: Map<number, number>;
  /** 16 kHz samples sent on this socket; Deepgram's result times count from these. */
  samplesSent: number;
  /**
   * Id of the line now showing interim text. Interim updates and the final
   * that settles them share it, so clients replace the line in place.
   */
  liveLineId: string | null;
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
  /** Positive generations fail closed unless the gateway supplied an ownership fence. */
  private readonly persistenceFences = new Map<string, RealtimeTranscriptPersistenceFence>();
  private readonly pendingTranscriptStores = new Map<string, Set<Promise<void>>>();
  /** Per-meeting capture mode. Absent => STANDARD. */
  private readonly meetingModes = new Map<string, MeetingMode>();
  /** Per capture: the next index for a remote (system-audio) voice. */
  private readonly speakerCounters = new Map<string, number>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly analytics: PosthogAnalyticsService,
    private readonly posthogLogs: PosthogLogsService,
    @Optional()
    @Inject(BROWSER_SPEAKER_ATTRIBUTION)
    private readonly browserSpeakerAttribution?: BrowserSpeakerAttribution,
    @Optional()
    private readonly roomAudio?: RoomAudioRecorderService,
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
        this.gracefullyCloseSession(session.meetingId, session.source, session.generation),
      ),
    );
  }

  isAvailable(): boolean {
    return this.client !== null;
  }

  registerCallback(
    meetingId: string,
    callback: TranscriptCallback,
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

  /** Called by the WS handler after it persists the mode to the DB. */
  setMeetingMode(meetingId: string, mode: MeetingMode, generation = 0): void {
    this.meetingModes.set(this.getCaptureKey(meetingId, generation), mode);
  }

  getMeetingMode(meetingId: string, generation = 0): MeetingMode {
    return this.meetingModes.get(this.getCaptureKey(meetingId, generation)) ?? 'STANDARD';
  }

  async processAudioChunk(chunk: AudioChunkPayload): Promise<void> {
    if (!this.client) {
      throw new Error('Deepgram not available');
    }

    const generation = chunk.captureGeneration ?? 0;
    if (
      this.getMeetingMode(chunk.meetingId, generation) === 'MEETING_ROOM' &&
      chunk.source === 'system'
    ) {
      return;
    }

    const language = chunk.transcriptionLanguage === 'fa' ? 'fa' : 'multi';
    const session = await this.getOrCreateSession(
      chunk.meetingId,
      chunk.source,
      generation,
      language,
    );
    if (!session) {
      throw new Error('Failed to create Deepgram session');
    }
    if (session.language !== language) {
      throw new Error('Deepgram transcription language changed mid-session');
    }

    session.lastActivityAt = Date.now();

    const audioBuffer = this.decodeAudioChunk(chunk);
    if (!audioBuffer) {
      throw new Error('Failed to decode audio chunk');
    }

    try {
      const pcmPayload = new Uint8Array(
        audioBuffer.buffer,
        audioBuffer.byteOffset,
        audioBuffer.byteLength,
      );
      const samples = audioBuffer.length / 2;
      session.clock.append(
        (session.samplesSent / 16_000) * 1000,
        ((session.samplesSent + samples) / 16_000) * 1000,
        chunk.timestamp,
      );
      session.connection.sendMedia(pcmPayload);
      this.keepRoomAudio(session, chunk, audioBuffer);
      session.samplesSent += samples;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to send audio to Deepgram: ${message}`);
      this.closeSession(chunk.meetingId, chunk.source, generation);
      throw error;
    }
  }

  closeSession(meetingId: string, source: 'system' | 'microphone', generation = 0): void {
    void this.gracefullyCloseSession(meetingId, source, generation);
  }

  closeAllSessions(meetingId: string, generation = 0): Promise<void> {
    return this.gracefullyCloseAllSessions(meetingId, generation);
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
    generation = 0,
  ): Promise<void> {
    const sessionKey = this.getSessionKey(meetingId, source, generation);
    const session = this.sessions.get(sessionKey);

    if (!session || this.closingSessions.has(sessionKey)) {
      return;
    }
    this.closingSessions.add(sessionKey);

    try {
      const socketClosed = this.waitForSocketClose(sessionKey);
      session.connection.sendCloseStream({ type: 'CloseStream' });
      await socketClosed;
      await session.processingTail;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(
        `Graceful Deepgram close failed for meeting ${meetingId} (${source}): ${message}`,
      );
    } finally {
      this.clearLiveLine(session);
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
      if (source === 'microphone') await this.roomAudio?.flush(meetingId);
      this.logger.log(`Closed Deepgram session for meeting ${meetingId} (${source})`);
    }
  }

  private async gracefullyCloseAllSessions(meetingId: string, generation = 0): Promise<void> {
    // Keep the callback and meeting mode alive while flushing so the trailing
    // final chunk is emitted live and stored with the correct speaker label.
    await Promise.all([
      this.gracefullyCloseSession(meetingId, 'system', generation),
      this.gracefullyCloseSession(meetingId, 'microphone', generation),
    ]);
    await this.waitForTranscriptStores(meetingId);
    await this.roomAudio?.flush(meetingId);
    this.unregisterCallback(meetingId, generation);
    this.meetingModes.delete(this.getCaptureKey(meetingId, generation));
    this.speakerCounters.delete(this.getCaptureKey(meetingId, generation));
  }

  /**
   * Numbers meeting-room voices across the whole meeting. Deepgram restarts
   * its speaker numbers on every new socket, so a reconnect (on this instance
   * or another) would otherwise hand an earlier voice's label, and its live
   * name, to someone else. Results on one socket are handled in order, so
   * each raw speaker is looked up once.
   */
  private async roomSpeakerIndex(
    session: LiveSession,
    rawSpeaker: number,
  ): Promise<number | null> {
    const existing = session.speakerIndexes.get(rawSpeaker);
    if (existing !== undefined) return existing;
    const index = await this.transcriptStore.nextRoomSpeakerIndex(session.meetingId);
    // Without the shared counter a local number could repeat one already handed
    // out (and named), so the line stays unlabeled rather than risk a wrong name.
    if (index === null) return null;
    session.speakerIndexes.set(rawSpeaker, index);
    return index;
  }

  /**
   * Numbers remote voices across the capture's sockets. Deepgram restarts its
   * speaker numbers on every new socket, so after a reconnect speaker 0 is a
   * new voice and gets a new label instead of an earlier voice's name.
   */
  private systemSpeakerIndex(session: LiveSession, rawSpeaker: number): number {
    const existing = session.speakerIndexes.get(rawSpeaker);
    if (existing !== undefined) return existing;
    const captureKey = this.getCaptureKey(session.meetingId, session.generation);
    const index = this.speakerCounters.get(captureKey) ?? 0;
    this.speakerCounters.set(captureKey, index + 1);
    session.speakerIndexes.set(rawSpeaker, index);
    return index;
  }

  /**
   * Keeps meeting-room mic audio for the end-of-meeting speaker pass, timed on
   * this socket's audio clock, which is exactly how the live transcript lines
   * are timed.
   */
  private keepRoomAudio(session: LiveSession, chunk: AudioChunkPayload, pcm: Buffer): void {
    if (!this.roomAudio?.isEnabled()) return;
    if (session.source !== 'microphone' || session.language === 'fa') return;
    if (this.getMeetingMode(session.meetingId, session.generation) !== 'MEETING_ROOM') return;
    if (chunk.sampleRate !== 16_000 || chunk.channels !== 1) return;
    const timelineMs = session.clock.toEpochMs((session.samplesSent / 16_000) * 1000);
    if (timelineMs === null) return;
    this.roomAudio.append(session.meetingId, timelineMs, pcm);
  }

  /** Resolves when the socket's 'close' event fires, or after a timeout. */
  private waitForSocketClose(sessionKey: string): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.closeWaiters.delete(sessionKey);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, GRACEFUL_CLOSE_TIMEOUT_MS);
      this.closeWaiters.set(sessionKey, done);
    });
  }

  private async getOrCreateSession(
    meetingId: string,
    source: 'system' | 'microphone',
    generation = 0,
    language: 'fa' | 'multi' = 'multi',
  ): Promise<LiveSession | null> {
    const sessionKey = this.getSessionKey(meetingId, source, generation);
    const existing = this.sessions.get(sessionKey);
    if (existing) {
      return existing;
    }

    let pending = this.sessionStarts.get(sessionKey);
    if (!pending) {
      pending = this.createSession(meetingId, source, generation, language);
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
    generation = 0,
    language: 'fa' | 'multi' = 'multi',
  ): Promise<LiveSession | null> {
    if (!this.client || !this.apiKey) {
      return null;
    }

    const sessionKey = this.getSessionKey(meetingId, source, generation);

    try {
      installDeepgramWebSocketGroups();
      const connection = await this.client.listen.v1.connect({
        Authorization: `Token ${this.apiKey}`,
        model: 'nova-3',
        language,
        smart_format: 'true',
        punctuate: 'true',
        interim_results: 'true',
        utterance_end_ms: '1000',
        vad_events: 'true',
        encoding: 'linear16',
        sample_rate: '16000',
        channels: '1',
        // Keep customer meeting audio out of Deepgram's Model Improvement Program.
        mip_opt_out: 'true',
        queryParams: { ...DEEPGRAM_STREAMING_DIARIZATION_QUERY },
      });

      const session: LiveSession = {
        meetingId,
        generation,
        connection,
        source,
        language,
        clock: new AudioClock(),
        lastActivityAt: Date.now(),
        processingTail: Promise.resolve(),
        speakerIndexes: new Map(),
        samplesSent: 0,
        liveLineId: null,
      };

      this.setupConnectionHandlers(session);
      connection.connect();
      await connection.waitForOpen();

      this.sessions.set(sessionKey, session);

      this.logger.log(
        `Created Deepgram live session for meeting ${meetingId} (${source}) with language=${language} diarize=${DEEPGRAM_STREAMING_DIARIZATION_QUERY.diarize}`,
      );
      this.captureDeepgramEvent(meetingId, 'deepgram_session_created', {
        source,
        sessionKey,
        language,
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
      session.processingTail = session.processingTail
        .then(async () => {
          if (data.type !== 'Results') {
            return;
          }

          const alternative = data.channel?.alternatives?.[0];
          const isFinal = data.is_final ?? false;
          if (!alternative?.transcript?.trim()) {
            // A final with no words settles audio an interim already showed
            // (noise read as a word, say). Clear that line on the client.
            if (isFinal && session.liveLineId) this.clearLiveLine(session);
            return;
          }

          const words = alternative.words ?? [];
          const startTime = words[0]?.start ?? 0;
          const endTime = words[words.length - 1]?.end ?? startTime;
          const mode = this.getMeetingMode(meetingId, session.generation);
          const splitGroups = isFinal ? splitConsecutiveDiarizedWords(words) : [];
          const units =
            splitGroups.length > 0
              ? splitGroups
              : [
                  {
                    text: alternative.transcript,
                    start: startTime,
                    end: endTime,
                    speaker: resolveDominantSpeaker(words),
                  },
                ];

          if (!isFinal) {
            this.logger.debug(`[Deepgram] Interim (${source}): "${alternative.transcript}"`);
          }
          const toEpochSeconds = (audioSeconds: number) =>
            (session.clock.toEpochMs(audioSeconds * 1000) ?? Date.now()) / 1000;

          // The words this result covers were shown as interim text under
          // liveLineId. A final reuses that id for its first line, so the
          // client swaps the interim for it, and the next interim starts a
          // new line.
          let lineId = session.liveLineId ?? createId();
          if (isFinal) session.liveLineId = null;
          else session.liveLineId = lineId;

          for (const unit of units) {
            if (isFinal && !unit.text.trim()) continue;
            let speaker: SpeakerLabel = 'unknown';
            if (mode === 'MEETING_ROOM' && source === 'microphone') {
              // Only final results take a new voice number; an interim shows
              // the number its voice already has, or 'room' until it has one.
              let index: number | null = null;
              if (unit.speaker !== undefined) {
                index = isFinal
                  ? await this.roomSpeakerIndex(session, unit.speaker)
                  : (session.speakerIndexes.get(unit.speaker) ?? null);
              }
              speaker = index !== null ? `them-${index}` : 'room';
            } else if (source === 'microphone') {
              speaker = 'me';
            } else if (unit.speaker !== undefined) {
              // As in a meeting room, only final results take a new voice number.
              const index = isFinal
                ? this.systemSpeakerIndex(session, unit.speaker)
                : session.speakerIndexes.get(unit.speaker);
              if (index !== undefined) speaker = `them-${index}`;
            }
            const payload: RealtimeTranscriptPayload = {
              id: lineId,
              meetingId,
              text: unit.text,
              speaker,
              startTime: toEpochSeconds(unit.start),
              endTime: toEpochSeconds(unit.end),
              confidence: alternative.confidence ?? 0,
              isFinal,
              source,
            };
            const speakerName = isFinal
              ? await this.browserSpeakerAttribution?.resolveLiveSpeakerName({
                  meetingId,
                  startTime: payload.startTime,
                  endTime: payload.endTime,
                  source,
                  speaker,
                })
              : null;
            if (speakerName) {
              payload.speakerDisplayName = speakerName.name;
              if (speakerName.override) payload.speakerNameOverride = true;
            }

            lineId = createId();
            const callback = this.callbacks.get(this.getCaptureKey(meetingId, session.generation));
            if (!isFinal) {
              // Interim text goes to clients only; it is never stored.
              callback?.(payload);
              continue;
            }
            this.logger.log(
              `[Deepgram] Final transcript (${source}/${speaker}): "${unit.text}" [confidence: ${(alternative.confidence ?? 0).toFixed(2)}]`,
            );
            this.captureDeepgramEvent(meetingId, 'deepgram_transcript_final', {
              source,
              speaker,
              confidence: alternative.confidence ?? 0,
              textLength: unit.text.length,
            });
            callback?.(payload);

            this.trackTranscriptStore(
              meetingId,
              this.storeTranscriptChunkIfCurrent(
                { ...payload, timestamp: Date.now() },
                session.generation,
              ),
            );
          }
        })
        .catch((error: unknown) => {
          this.logger.error(
            `Failed to process ordered Deepgram result for meeting ${meetingId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    });

    connection.on('error', (error: Error) => {
      this.logger.error(`Deepgram error for meeting ${meetingId}: ${error.message}`);
      this.captureDeepgramEvent(meetingId, 'deepgram_session_error', {
        source,
        error: error.message,
      });
    });

    connection.on('close', () => {
      const sessionKey = this.getSessionKey(meetingId, source, session.generation);
      this.sessions.delete(sessionKey);
      // A socket that closes mid-utterance never sends the final for the
      // interim line on screen; clear it once queued results are handled.
      session.processingTail = session.processingTail.then(() => this.clearLiveLine(session));
      // The meeting may go on through another instance, which never sees this
      // socket's room audio, so store what was kept of it now.
      if (source === 'microphone') void this.roomAudio?.flush(meetingId);
      this.closeWaiters.get(sessionKey)?.();
      this.captureDeepgramEvent(meetingId, 'deepgram_session_closed', {
        source,
      });
    });
  }

  /**
   * Settles the interim line with no text, which clients take as "remove it".
   * Nothing is stored.
   */
  private clearLiveLine(session: LiveSession): void {
    const id = session.liveLineId;
    session.liveLineId = null;
    if (!id) return;
    const now =
      (session.clock.toEpochMs((session.samplesSent / 16_000) * 1000) ?? Date.now()) / 1000;
    this.callbacks.get(this.getCaptureKey(session.meetingId, session.generation))?.({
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

  private async storeTranscriptChunk(chunk: LiveTranscriptChunk): Promise<void> {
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
        provider: 'deepgram',
        model: 'nova-3',
        providerModel: 'deepgram-nova-3',
      });
    } catch (error) {
      this.logger.error('Failed to store transcript chunk', error);
      this.captureDeepgramEvent(chunk.meetingId, 'deepgram_transcript_store_failed', {
        source: chunk.source,
        error: error instanceof Error ? error.message : 'Unknown error',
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
