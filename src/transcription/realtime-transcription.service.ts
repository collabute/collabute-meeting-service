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
import type {
  AudioChunkPayload,
  EchoRiskPayload,
  LiveTranscriptChunk,
  RealtimeTranscriptPayload,
  SpeakerLabel,
} from './transcription.types';
import { LoopbackRiskAnalyzerService } from './loopback-risk-analyzer.service';
import { TranscriptMergeService } from './transcript-merge.service';
import { TranscriptDedupeService } from './transcript-dedupe.service';

interface LiveSession {
  meetingId: string;
  connection: ListenLiveClient;
  source: 'system' | 'microphone';
  startTime: number;
  lastActivityAt: number;
}

interface MeetingCallbacks {
  onTranscript: (payload: RealtimeTranscriptPayload) => void;
  onEchoRisk?: (payload: EchoRiskPayload) => void;
}

@Injectable()
export class RealtimeTranscriptionService implements OnModuleDestroy {
  private readonly logger = new Logger(RealtimeTranscriptionService.name);
  private readonly client: DeepgramClient | null;
  private readonly sessions = new Map<string, LiveSession>();
  private readonly callbacks = new Map<string, MeetingCallbacks>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  private readonly mergeEnabled: boolean;
  private readonly loopbackEnabled: boolean;
  private readonly corrThreshold: number;
  private readonly highRiskHoldMs: number;
  private readonly reorderWindowMs: number;
  private readonly dedupeWindowSec: number;
  private readonly dedupeSimilarityThreshold: number;
  private readonly repeatWindowSec: number;
  private readonly repeatSimilarityThreshold: number;
  private readonly debugEnabled: boolean;

  constructor(
    private readonly configService: ConfigService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly loopbackAnalyzer: LoopbackRiskAnalyzerService,
    private readonly transcriptMerge: TranscriptMergeService,
    private readonly transcriptDedupe: TranscriptDedupeService,
  ) {
    this.mergeEnabled = this.parseBool(
      this.configService.get<string>('RT_TRANSCRIPT_MERGE_ENABLED'),
      true,
    );
    this.loopbackEnabled = this.parseBool(
      this.configService.get<string>('RT_LOOPBACK_GATING_ENABLED'),
      true,
    );
    this.corrThreshold =
      this.configService.get<number>('RT_LOOPBACK_CORR_THRESHOLD') ?? 0.6;
    this.highRiskHoldMs =
      this.configService.get<number>('RT_LOOPBACK_HIGH_RISK_HOLD_MS') ?? 800;
    this.reorderWindowMs =
      this.configService.get<number>('RT_MERGE_REORDER_WINDOW_MS') ?? 1200;
    this.dedupeWindowSec =
      this.configService.get<number>('RT_TRANSCRIPT_DEDUPE_WINDOW_SEC') ?? 1.5;
    this.dedupeSimilarityThreshold =
      this.configService.get<number>('RT_TRANSCRIPT_DEDUPE_SIM_THRESHOLD') ??
      0.85;
    this.repeatWindowSec =
      this.configService.get<number>('RT_TRANSCRIPT_REPEAT_WINDOW_SEC') ?? 4;
    this.repeatSimilarityThreshold =
      this.configService.get<number>('RT_TRANSCRIPT_REPEAT_SIM_THRESHOLD') ??
      0.82;
    this.debugEnabled = this.parseBool(
      this.configService.get<unknown>('RT_TRANSCRIPT_DEBUG_ENABLED'),
      false,
    );

    const apiKey = this.configService.get<string>('DEEPGRAM_API_KEY');
    if (!apiKey) {
      this.logger.warn(
        'DEEPGRAM_API_KEY not configured - real-time transcription disabled',
      );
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

  registerCallback(meetingId: string, callbacks: MeetingCallbacks): void {
    this.callbacks.set(meetingId, callbacks);
  }

  unregisterCallback(meetingId: string): void {
    this.callbacks.delete(meetingId);
  }

  hasCallback(meetingId: string): boolean {
    return this.callbacks.has(meetingId);
  }

  processAudioChunk(chunk: AudioChunkPayload): void {
    if (!this.client) {
      this.logger.warn('Deepgram not available, skipping audio chunk');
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

    const decoded = this.decodeAudioChunk(chunk);
    if (!decoded) {
      return;
    }

    if (this.loopbackEnabled) {
      const echoRisk = this.loopbackAnalyzer.ingestChunk(
        chunk.meetingId,
        chunk.source,
        decoded.float,
        chunk.sampleRate,
        Date.now(),
        this.corrThreshold,
        this.highRiskHoldMs,
      );
      if (echoRisk) {
        this.callbacks.get(chunk.meetingId)?.onEchoRisk?.(echoRisk);
      }
    }

    try {
      const arrayBuffer = decoded.pcm16.buffer.slice(
        decoded.pcm16.byteOffset,
        decoded.pcm16.byteOffset + decoded.pcm16.byteLength,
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

    if (!session) return;

    try {
      session.connection.requestClose();
    } catch {
      // ignore close errors
    }
    this.sessions.delete(sessionKey);
    this.logger.log(`Closed Deepgram session for meeting ${meetingId} (${source})`);
  }

  closeAllSessions(meetingId: string): void {
    this.closeSession(meetingId, 'system');
    this.closeSession(meetingId, 'microphone');
    this.flushPendingSegments(meetingId);
    this.transcriptDedupe.clearMeeting(meetingId);
    this.unregisterCallback(meetingId);
  }

  private flushPendingSegments(meetingId: string): void {
    if (!this.mergeEnabled) return;
    const pending = this.transcriptMerge.flushMeeting(meetingId);
    for (const segment of pending) {
      this.emitAndStoreFinalSegment(segment);
    }
  }

  private createSession(
    meetingId: string,
    source: 'system' | 'microphone',
  ): LiveSession | null {
    if (!this.client) {
      return null;
    }

    const sessionKey = this.getSessionKey(meetingId, source);

    try {
      const connection = this.client.listen.live({
        model: 'nova-3',
        language: 'en',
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
      this.logger.log(
        `Created Deepgram live session for meeting ${meetingId} (${source})`,
      );
      return session;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to create Deepgram session: ${message}`);
      return null;
    }
  }

  private setupConnectionHandlers(session: LiveSession): void {
    const { connection, meetingId, source } = session;

    connection.on(LiveTranscriptionEvents.Open, () => {
      this.logger.log(
        `Deepgram session started for meeting ${meetingId} (${source})`,
      );
    });

    connection.on(
      LiveTranscriptionEvents.Transcript,
      (data: LiveTranscriptionEvent) => {
        const alternative = data.channel?.alternatives?.[0];
        if (!alternative?.transcript?.trim()) return;

        const words = alternative.words ?? [];
        const startTime = words[0]?.start ?? 0;
        const endTime = words[words.length - 1]?.end ?? startTime;
        const diarizedSpeaker = this.extractDiarizedSpeaker(words);

        const sourceSpeaker = this.getSourceSpeaker(
          source,
          diarizedSpeaker,
        );

        const payload: RealtimeTranscriptPayload = {
          id: createId(),
          meetingId,
          text: alternative.transcript,
          speaker: sourceSpeaker.speaker,
          startTime: session.startTime / 1000 + startTime,
          endTime: session.startTime / 1000 + endTime,
          confidence: alternative.confidence ?? 0,
          isFinal: data.is_final ?? false,
          source,
          attributionMode: sourceSpeaker.mode,
          attributionConfidence: sourceSpeaker.confidence,
          isOverlap: false,
        };

        if (!data.is_final && source === 'microphone') {
          const snapshot = this.loopbackEnabled
            ? this.loopbackAnalyzer.getSnapshot(meetingId)
            : null;
          if (snapshot?.highLoopback || snapshot?.systemSpeechActive) {
            return;
          }
        }

        if (data.is_final) {
          this.handleFinalTranscript(payload);
        } else {
          this.callbacks.get(meetingId)?.onTranscript(payload);
        }
      },
    );

    connection.on(LiveTranscriptionEvents.Error, (error: Error) => {
      this.logger.error(`Deepgram error for meeting ${meetingId}: ${error.message}`);
    });

    connection.on(LiveTranscriptionEvents.Close, () => {
      const sessionKey = this.getSessionKey(meetingId, source);
      this.sessions.delete(sessionKey);
    });
  }

  private handleFinalTranscript(payload: RealtimeTranscriptPayload): void {
    const snapshot = this.loopbackEnabled
      ? this.loopbackAnalyzer.getSnapshot(payload.meetingId)
      : null;

    const isMic = payload.source === 'microphone';
    const highLoopback = Boolean(snapshot?.highLoopback);
    const isOverlap = Boolean(snapshot?.overlap);
    const echoEval = this.transcriptDedupe.evaluateSystemEcho(
      payload,
      this.dedupeWindowSec,
      this.dedupeSimilarityThreshold,
    );
    const isDuplicateEcho = echoEval.matched;

    if (isMic && (highLoopback || isDuplicateEcho)) {
      this.debugTranscriptDecision('drop', payload, {
        reason: highLoopback ? 'loopback' : 'text-duplicate-echo',
        correlation: snapshot?.correlation ?? null,
        echoScore: echoEval.bestScore,
        echoCandidates: echoEval.candidateCount,
      });
      this.logger.debug(
        `[RealtimeTranscription] Suppressed mic segment (${payload.meetingId}) due to ${highLoopback ? 'loopback' : 'text-duplicate-echo'}`,
      );
      return;
    }

    let finalPayload: RealtimeTranscriptPayload = {
      ...payload,
      isOverlap,
      attributionMode: isOverlap ? 'overlap' : payload.attributionMode,
    };

    if (isMic) {
      const strongLocal = this.hasStrongLocalSpeechEvidence(
        payload,
        snapshot,
        isDuplicateEcho,
      );
      finalPayload = {
        ...finalPayload,
        speaker: strongLocal ? 'me' : 'unknown',
        attributionMode: strongLocal ? 'source_forced' : 'suppressed',
        attributionConfidence: strongLocal ? 0.92 : 0.35,
        suppressedReason: strongLocal ? undefined : 'low_snr',
      };
    }

    if (!this.mergeEnabled) {
      this.emitAndStoreFinalSegment(finalPayload);
      return;
    }

    const merged = this.transcriptMerge.enqueue(
      finalPayload,
      this.reorderWindowMs,
    );
    for (const segment of merged) {
      this.emitAndStoreFinalSegment(segment);
    }
  }

  private emitAndStoreFinalSegment(payload: RealtimeTranscriptPayload): void {
    if (payload.source === 'microphone') {
      const echoEval = this.transcriptDedupe.evaluateSystemEcho(
        payload,
        this.dedupeWindowSec,
        this.dedupeSimilarityThreshold,
      );
      if (echoEval.matched) {
        this.debugTranscriptDecision('drop', payload, {
          reason: 'text-duplicate-echo-post-merge',
          echoScore: echoEval.bestScore,
          echoCandidates: echoEval.candidateCount,
        });
        return;
      }
    }

    const repeatEval = this.transcriptDedupe.evaluateSameSourceRepeat(
      payload,
      this.repeatWindowSec,
      this.repeatSimilarityThreshold,
    );
    if (repeatEval.matched) {
      this.debugTranscriptDecision('drop', payload, {
        reason: 'same-source-repeat',
        repeatScore: repeatEval.bestScore,
        repeatCandidates: repeatEval.candidateCount,
      });
      return;
    }

    if (
      payload.source === 'microphone' &&
      payload.speaker === 'unknown' &&
      payload.suppressedReason === 'low_snr'
    ) {
      this.debugTranscriptDecision('drop', payload, {
        reason: 'low-snr-unknown-mic',
      });
      return;
    }

    if (payload.source === 'system') {
      this.transcriptDedupe.rememberSystemSegment(payload);
    }
    this.transcriptDedupe.rememberFinalSegment(payload);

    this.callbacks.get(payload.meetingId)?.onTranscript(payload);
    void this.storeTranscriptChunk({
      ...payload,
      timestamp: Date.now(),
    });
    this.debugTranscriptDecision('emit', payload, {
      attributionMode: payload.attributionMode,
      attributionConfidence: payload.attributionConfidence ?? null,
      overlap: payload.isOverlap ?? false,
    });
  }

  private extractDiarizedSpeaker(
    words: Array<{ speaker?: number }>,
  ): number | null {
    const speakerNum = words[0]?.speaker;
    if (speakerNum === undefined || Number.isNaN(speakerNum)) {
      return null;
    }
    return speakerNum;
  }

  private getSourceSpeaker(
    source: 'system' | 'microphone',
    diarizedSpeaker: number | null,
  ): { speaker: SpeakerLabel; mode: 'source_forced' | 'diarized'; confidence: number } {
    if (source === 'microphone') {
      return { speaker: 'unknown', mode: 'source_forced', confidence: 0.5 };
    }

    if (diarizedSpeaker !== null) {
      return {
        speaker: `them-${diarizedSpeaker}`,
        mode: 'diarized',
        confidence: 0.8,
      };
    }

    return { speaker: 'unknown', mode: 'source_forced', confidence: 0.6 };
  }

  private hasStrongLocalSpeechEvidence(
    payload: RealtimeTranscriptPayload,
    snapshot:
      | {
          correlation: number;
          micSpeechActive: boolean;
          systemSpeechActive: boolean;
          highLoopback: boolean;
          overlap: boolean;
        }
      | null,
    isDuplicateEcho: boolean,
  ): boolean {
    if (isDuplicateEcho) return false;
    if (payload.text.trim().length < 8) return false;
    if (!snapshot) return payload.confidence >= 0.9;
    if (!snapshot.micSpeechActive) return false;
    if (snapshot.systemSpeechActive) return false;
    if (snapshot.highLoopback) return false;
    if (snapshot.correlation >= this.corrThreshold * 0.85) return false;
    return payload.confidence >= 0.8;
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
      this.logger.error('Failed to store transcript chunk', error);
    }
  }

  private decodeAudioChunk(
    chunk: AudioChunkPayload,
  ): { float: Float32Array; pcm16: Buffer } | null {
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

      return {
        float: floatArray,
        pcm16: Buffer.from(int16Array.buffer),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to decode audio chunk: ${message}`);
      return null;
    }
  }

  private getSessionKey(
    meetingId: string,
    source: 'system' | 'microphone',
  ): string {
    return `${meetingId}:${source}`;
  }

  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      const staleThreshold = 60000;
      for (const [key, session] of this.sessions.entries()) {
        if (now - session.lastActivityAt <= staleThreshold) continue;
        this.logger.log(
          `Cleaning up stale session for meeting ${session.meetingId}`,
        );
        try {
          session.connection.requestClose();
        } catch {
          // ignore
        }
        this.sessions.delete(key);
      }
    }, 30000);
  }

  private stopCleanupInterval(): void {
    if (!this.cleanupInterval) return;
    clearInterval(this.cleanupInterval);
    this.cleanupInterval = null;
  }

  private parseBool(value: unknown, defaultValue: boolean): boolean {
    if (value === undefined || value === null) return defaultValue;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value !== 'string') return defaultValue;

    const v = value.trim().toLowerCase();
    if (v === 'false' || v === '0' || v === 'off') return false;
    if (v === 'true' || v === '1' || v === 'on') return true;
    return defaultValue;
  }

  private debugTranscriptDecision(
    decision: 'emit' | 'drop',
    payload: RealtimeTranscriptPayload,
    meta: Record<string, unknown> = {},
  ): void {
    if (!this.debugEnabled) return;
    const preview = payload.text.replace(/\s+/g, ' ').trim().slice(0, 140);
    const fields = {
      decision,
      meetingId: payload.meetingId,
      source: payload.source,
      speaker: payload.speaker,
      confidence: Number(payload.confidence.toFixed(3)),
      isFinal: payload.isFinal,
      textPreview: preview,
      ...meta,
    };
    this.logger.debug(`[RT_DEBUG] ${JSON.stringify(fields)}`);
  }
}
