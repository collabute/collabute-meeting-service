import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createId } from '@paralleldrive/cuid2';
import type { SpeechInputChunkPayload } from '../websocket/websocket.types';

const FIREWORKS_TRANSCRIPTION_URL =
  'https://audio-prod.api.fireworks.ai/v1/audio/transcriptions';
const FIREWORKS_TRANSCRIPTION_MODEL = 'accounts/fireworks/models/whisper-v3';
const LANGUAGE_HINT = 'en';
const FIREWORKS_VAD_MODEL = 'silero';
const TARGET_SAMPLE_RATE = 24000;
const TRANSCRIPTION_TIMEOUT_MS = 20000;
const CHANNELS = 1;
const SILENCE_THRESHOLD = 0.02;
const PRE_ROLL_CHUNKS = 2;
const UTTERANCE_SILENCE_MS = 900;
const MIN_UTTERANCE_FLOAT_SAMPLES = 2400;
const MIN_SOURCE_SAMPLE_RATE = 8000;
const MAX_SOURCE_SAMPLE_RATE = 96000;
const MAX_RESAMPLED_SAMPLES_PER_CHUNK = TARGET_SAMPLE_RATE * 5;
const STALE_SESSION_MS = 60000;

interface SpeechInputTranscriptEvent {
  id: string;
  sessionId: string;
  text: string;
  isFinal: boolean;
  createdAt: number;
}

type SpeechInputCallback = (payload: SpeechInputTranscriptEvent) => void;
type SpeechInputErrorCallback = (payload: SpeechInputProviderErrorEvent) => void;

export interface SpeechInputProviderErrorEvent {
  sessionId: string;
  utteranceIndex: number;
  code: string;
  message: string;
  status?: number;
  providerCode?: string;
  requestId?: string;
  retryable: boolean;
}

interface FireworksErrorPayload {
  error?: {
    code?: string;
    message?: string;
    type?: string;
  };
  code?: string;
  message?: string;
  type?: string;
}

interface SpeechInputSession {
  sessionId: string;
  startTime: number;
  lastActivityAt: number;
  preRollBuffers: Buffer[];
  utteranceBuffers: Buffer[];
  utteranceActive: boolean;
  lastSpeechAt: number | null;
  sampleRate: number;
  finalizeTimer: NodeJS.Timeout | null;
  transcriptionQueue: Promise<void>;
  hasLoggedFirstChunk: boolean;
  utteranceIndex: number;
  fixtureDir: string | null;
}

class FireworksTranscriptionError extends Error {
  readonly status?: number;
  readonly providerCode?: string;
  readonly requestId?: string;
  readonly retryable: boolean;
  readonly code: string;

  constructor(
    message: string,
    {
      status,
      providerCode,
      requestId,
      retryable,
      code,
    }: {
      status?: number;
      providerCode?: string;
      requestId?: string;
      retryable: boolean;
      code: string;
    },
  ) {
    super(message);
    this.name = 'FireworksTranscriptionError';
    this.status = status;
    this.providerCode = providerCode;
    this.requestId = requestId;
    this.retryable = retryable;
    this.code = code;
  }
}

function decodeFloat32Chunk(chunk: SpeechInputChunkPayload): Float32Array | null {
  try {
    const float32Buffer = Buffer.from(chunk.data, 'base64');
    return new Float32Array(
      float32Buffer.buffer,
      float32Buffer.byteOffset,
      float32Buffer.length / 4,
    );
  } catch {
    return null;
  }
}

function toMono(floatArray: Float32Array, channels: number): Float32Array {
  if (channels <= 1) {
    return floatArray;
  }

  const frameCount = Math.floor(floatArray.length / channels);
  const mono = new Float32Array(frameCount);

  for (let frame = 0; frame < frameCount; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      sum += floatArray[frame * channels + channel] ?? 0;
    }
    mono[frame] = sum / channels;
  }

  return mono;
}

function resampleFloat32(
  input: Float32Array,
  sourceRate: number,
  targetRate: number,
): Float32Array {
  if (sourceRate === targetRate || input.length === 0) {
    return input;
  }

  const ratio = targetRate / sourceRate;
  const outputLength = Math.max(1, Math.round(input.length * ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < outputLength; i++) {
    const sourceIndex = i / ratio;
    const lowerIndex = Math.floor(sourceIndex);
    const upperIndex = Math.min(input.length - 1, lowerIndex + 1);
    const interpolation = sourceIndex - lowerIndex;
    output[i] =
      input[lowerIndex] + (input[upperIndex] - input[lowerIndex]) * interpolation;
  }

  return output;
}

function calculateRmsLevel(buffer: Buffer): number {
  const floatArray = new Float32Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.length / 4,
  );
  if (floatArray.length === 0) {
    return 0;
  }

  let sum = 0;
  for (let i = 0; i < floatArray.length; i++) {
    sum += floatArray[i] * floatArray[i];
  }

  return Math.min(1, Math.sqrt(sum / floatArray.length) * 3);
}

function float32ToPcm16Buffer(float32Buffer: Buffer): Buffer {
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
}

function createWavBuffer(
  pcm16Buffer: Buffer,
  sampleRate: number,
  channels: number,
): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm16Buffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm16Buffer.length, 40);

  return Buffer.concat([header, pcm16Buffer]);
}

function normalizeTranscript(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

@Injectable()
export class SpeechInputTranscriptionService implements OnModuleDestroy {
  private readonly logger = new Logger(SpeechInputTranscriptionService.name);
  private readonly apiKey: string | null;
  private readonly sessions = new Map<string, SpeechInputSession>();
  private readonly callbacks = new Map<string, SpeechInputCallback>();
  private readonly errorCallbacks = new Map<string, SpeechInputErrorCallback>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('FIREWORKS_API_KEY');
    if (!apiKey) {
      this.logger.warn(
        'FIREWORKS_API_KEY not configured - speech input transcription disabled',
      );
      this.apiKey = null;
      return;
    }

    this.apiKey = apiKey;
    this.startCleanupInterval();
  }

  onModuleDestroy(): void {
    this.stopCleanupInterval();
    for (const sessionId of this.sessions.keys()) {
      void this.stopSession(sessionId);
    }
  }

  isAvailable(): boolean {
    return this.apiKey !== null;
  }

  startSession(sessionId: string): boolean {
    if (!this.apiKey) {
      return false;
    }

    if (this.sessions.has(sessionId)) {
      return true;
    }

    const captureFixtures = this.configService.get<string>('SPEECH_INPUT_CAPTURE_FIXTURES');
    const fixtureDir =
      captureFixtures === '1'
        ? join(
            process.cwd(),
            'output',
            'transcribe',
            `speech-input-${sessionId}`,
          )
        : null;

    const session: SpeechInputSession = {
      sessionId,
      startTime: Date.now(),
      lastActivityAt: Date.now(),
      preRollBuffers: [],
      utteranceBuffers: [],
      utteranceActive: false,
      lastSpeechAt: null,
      sampleRate: TARGET_SAMPLE_RATE,
      finalizeTimer: null,
      transcriptionQueue: Promise.resolve(),
      hasLoggedFirstChunk: false,
      utteranceIndex: 0,
      fixtureDir,
    };

    this.sessions.set(sessionId, session);
    this.logger.log(`Created speech input session ${sessionId}`);
    this.logger.log(`Speech input session opened ${sessionId}`);
    return true;
  }

  async stopSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.callbacks.delete(sessionId);
      this.errorCallbacks.delete(sessionId);
      return;
    }

    this.clearFinalizeTimer(session);
    if (session.utteranceActive) {
      this.queueCurrentUtteranceForTranscription(session);
    }

    try {
      await session.transcriptionQueue;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(
        `Speech input transcription queue failed for ${sessionId}: ${message}`,
      );
    }

    this.sessions.delete(sessionId);
    this.callbacks.delete(sessionId);
    this.errorCallbacks.delete(sessionId);
    this.logger.log(`Closed speech input session ${sessionId}`);
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  registerCallback(sessionId: string, callback: SpeechInputCallback): void {
    this.callbacks.set(sessionId, callback);
  }

  registerErrorCallback(
    sessionId: string,
    callback: SpeechInputErrorCallback,
  ): void {
    this.errorCallbacks.set(sessionId, callback);
  }

  unregisterCallback(sessionId: string): void {
    this.callbacks.delete(sessionId);
    this.errorCallbacks.delete(sessionId);
  }

  processAudioChunk(chunk: SpeechInputChunkPayload): void {
    const session = this.sessions.get(chunk.sessionId);
    if (!session) {
      this.logger.warn(`Speech input session ${chunk.sessionId} not found`);
      return;
    }

    const decoded = decodeFloat32Chunk(chunk);
    if (!decoded) {
      this.logger.error(`Failed to decode speech input audio for ${chunk.sessionId}`);
      return;
    }

    if (
      chunk.sampleRate < MIN_SOURCE_SAMPLE_RATE ||
      chunk.sampleRate > MAX_SOURCE_SAMPLE_RATE
    ) {
      this.logger.warn(
        `Ignoring speech input chunk for ${chunk.sessionId}: unsupported sample rate ${chunk.sampleRate}`,
      );
      return;
    }

    if (decoded.length === 0) {
      this.logger.warn(
        `Ignoring speech input chunk for ${chunk.sessionId}: empty audio payload`,
      );
      return;
    }

    const mono = toMono(decoded, chunk.channels);
    const resampled = resampleFloat32(mono, chunk.sampleRate, TARGET_SAMPLE_RATE);

    if (resampled.length > MAX_RESAMPLED_SAMPLES_PER_CHUNK) {
      this.logger.warn(
        `Ignoring speech input chunk for ${chunk.sessionId}: resampled payload too large (${resampled.length} samples)`,
      );
      return;
    }

    const buffer = Buffer.from(resampled.buffer.slice(0));
    const level = calculateRmsLevel(buffer);

    session.lastActivityAt = Date.now();
    session.sampleRate = TARGET_SAMPLE_RATE;

    if (!session.hasLoggedFirstChunk) {
      session.hasLoggedFirstChunk = true;
      this.logger.log(
        `Received first speech input chunk for ${chunk.sessionId} (${chunk.sampleRate}Hz -> ${TARGET_SAMPLE_RATE}Hz)`,
      );
    }

    this.pushPreRollBuffer(session, buffer);

    if (session.utteranceActive || level > SILENCE_THRESHOLD) {
      const startedNow = !session.utteranceActive;
      if (startedNow) {
        this.startUtterance(session);
      } else {
        session.utteranceBuffers.push(Buffer.from(buffer));
      }
    }

    if (level > SILENCE_THRESHOLD) {
      session.lastSpeechAt = Date.now();
      this.scheduleFinalize(session);
    }
  }

  private startUtterance(session: SpeechInputSession): void {
    session.utteranceActive = true;
    session.utteranceBuffers = session.preRollBuffers.map((buffer) =>
      Buffer.from(buffer),
    );
    session.preRollBuffers = [];
  }

  private queueCurrentUtteranceForTranscription(session: SpeechInputSession): void {
    if (!session.utteranceActive || session.utteranceBuffers.length === 0) {
      this.resetUtterance(session);
      return;
    }

    const utteranceBuffer = Buffer.concat(session.utteranceBuffers);
    this.resetUtterance(session);

    const floatSamples = utteranceBuffer.length / 4;
    if (floatSamples < MIN_UTTERANCE_FLOAT_SAMPLES) {
      this.logger.log(
        `Ignored short speech input utterance for ${session.sessionId} (${floatSamples} samples)`,
      );
      return;
    }

    session.utteranceIndex += 1;
    const utteranceIndex = session.utteranceIndex;
    const durationSeconds = floatSamples / session.sampleRate;

    this.logger.log(
      `Finalized speech input utterance ${utteranceIndex} for ${session.sessionId} (${durationSeconds.toFixed(2)}s)`,
    );

    session.transcriptionQueue = session.transcriptionQueue
      .then(async () => {
        this.logger.log(
          `Starting Fireworks speech transcription for ${session.sessionId} utterance ${utteranceIndex}`,
        );

        const text = await this.transcribeBuffer(
          session,
          utteranceIndex,
          utteranceBuffer,
          session.sampleRate,
        );

        if (!text) {
          this.logger.log(
            `Fireworks speech transcription returned empty text for ${session.sessionId} utterance ${utteranceIndex}`,
          );
          return;
        }

        this.logger.log(
          `Completed Fireworks speech transcription for ${session.sessionId} utterance ${utteranceIndex}`,
        );

        const callback = this.callbacks.get(session.sessionId);
        if (!callback) {
          return;
        }

        callback({
          id: createId(),
          sessionId: session.sessionId,
          text,
          isFinal: true,
          createdAt: Date.now(),
        });
      })
      .catch((error) => {
        const providerError = this.toProviderErrorPayload(
          session.sessionId,
          utteranceIndex,
          error,
        );
        this.logger.error(
          `Fireworks speech transcription failed for ${session.sessionId} utterance ${utteranceIndex}: ${providerError.message} code=${providerError.code} status=${providerError.status ?? 'n/a'} providerCode=${providerError.providerCode ?? 'n/a'} requestId=${providerError.requestId ?? 'n/a'}`,
        );
        const callback = this.errorCallbacks.get(session.sessionId);
        callback?.(providerError);
      });
  }

  private async transcribeBuffer(
    session: SpeechInputSession,
    utteranceIndex: number,
    float32Buffer: Buffer,
    sampleRate: number,
  ): Promise<string> {
    if (!this.apiKey) {
      throw new Error('Fireworks API key not configured');
    }

    const pcm16Buffer = float32ToPcm16Buffer(float32Buffer);
    const wavBuffer = createWavBuffer(pcm16Buffer, sampleRate, CHANNELS);
    this.persistFixture(session, utteranceIndex, wavBuffer);

    const formData = new FormData();
    formData.append(
      'file',
      new Blob([Uint8Array.from(wavBuffer)], { type: 'audio/wav' }),
      'speech-input.wav',
    );
    formData.append('model', FIREWORKS_TRANSCRIPTION_MODEL);
    formData.append('temperature', '0');
    formData.append('vad_model', FIREWORKS_VAD_MODEL);
    formData.append('language', LANGUAGE_HINT);

    const abortController = new AbortController();
    const timeout = setTimeout(
      () => abortController.abort(),
      TRANSCRIPTION_TIMEOUT_MS,
    );

    let response: Response;
    try {
      response = await fetch(FIREWORKS_TRANSCRIPTION_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: formData,
        signal: abortController.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || message.toLowerCase().includes('aborted'))
      ) {
        throw new FireworksTranscriptionError(
          `Fireworks transcription timed out after ${TRANSCRIPTION_TIMEOUT_MS}ms`,
          {
            code: 'FIREWORKS_TIMEOUT',
            retryable: true,
          },
        );
      }
      throw new FireworksTranscriptionError(
        `Fireworks transcription network failure: ${message}`,
        {
          code: 'FIREWORKS_NETWORK_ERROR',
          retryable: true,
        },
      );
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      const errorText = await response.text();
      const parsed = this.parseFireworksError(errorText);
      const requestId = response.headers.get('x-request-id') ?? undefined;
      throw new FireworksTranscriptionError(
        `Fireworks transcription request failed (${response.status}): ${parsed.message ?? response.statusText}`,
        {
          code: this.mapStatusToCode(response.status),
          status: response.status,
          providerCode: parsed.code,
          requestId,
          retryable: this.isRetryableStatus(response.status),
        },
      );
    }

    const payload = (await response.json()) as { text?: string; error?: unknown };
    if (payload.error) {
      throw new FireworksTranscriptionError(
        'Fireworks returned an error payload in a successful response',
        {
          code: 'FIREWORKS_INVALID_RESPONSE',
          retryable: false,
        },
      );
    }
    return normalizeTranscript(payload.text ?? '');
  }

  private parseFireworksError(rawBody: string): { code?: string; message?: string } {
    if (!rawBody) {
      return {};
    }

    try {
      const payload = JSON.parse(rawBody) as FireworksErrorPayload;
      return {
        code: payload.error?.code ?? payload.code ?? payload.error?.type ?? payload.type,
        message: payload.error?.message ?? payload.message,
      };
    } catch {
      return { message: rawBody.slice(0, 300) };
    }
  }

  private mapStatusToCode(status: number): string {
    if (status === 401 || status === 403) return 'FIREWORKS_AUTH_FAILED';
    if (status === 429) return 'FIREWORKS_RATE_LIMITED';
    if (status >= 500) return 'FIREWORKS_PROVIDER_UNAVAILABLE';
    if (status >= 400) return 'FIREWORKS_BAD_REQUEST';
    return 'FIREWORKS_REQUEST_FAILED';
  }

  private isRetryableStatus(status: number): boolean {
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }

  private toProviderErrorPayload(
    sessionId: string,
    utteranceIndex: number,
    error: unknown,
  ): SpeechInputProviderErrorEvent {
    if (error instanceof FireworksTranscriptionError) {
      return {
        sessionId,
        utteranceIndex,
        code: error.code,
        message: error.message,
        status: error.status,
        providerCode: error.providerCode,
        requestId: error.requestId,
        retryable: error.retryable,
      };
    }

    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      sessionId,
      utteranceIndex,
      code: 'FIREWORKS_UNKNOWN_ERROR',
      message,
      retryable: false,
    };
  }

  private persistFixture(
    session: SpeechInputSession,
    utteranceIndex: number,
    wavBuffer: Buffer,
  ): void {
    if (!session.fixtureDir) {
      return;
    }

    mkdirSync(session.fixtureDir, { recursive: true });
    writeFileSync(
      join(session.fixtureDir, `utterance-${String(utteranceIndex).padStart(3, '0')}.wav`),
      wavBuffer,
    );
  }

  private pushPreRollBuffer(session: SpeechInputSession, buffer: Buffer): void {
    if (session.utteranceActive) {
      return;
    }

    session.preRollBuffers.push(Buffer.from(buffer));
    if (session.preRollBuffers.length > PRE_ROLL_CHUNKS) {
      session.preRollBuffers.shift();
    }
  }

  private scheduleFinalize(session: SpeechInputSession): void {
    this.clearFinalizeTimer(session);
    session.finalizeTimer = setTimeout(() => {
      const elapsedSinceSpeech =
        session.lastSpeechAt == null
          ? UTTERANCE_SILENCE_MS
          : Date.now() - session.lastSpeechAt;

      if (elapsedSinceSpeech < UTTERANCE_SILENCE_MS) {
        this.scheduleFinalize(session);
        return;
      }

      this.queueCurrentUtteranceForTranscription(session);
    }, UTTERANCE_SILENCE_MS);
  }

  private clearFinalizeTimer(session: SpeechInputSession): void {
    if (!session.finalizeTimer) {
      return;
    }

    clearTimeout(session.finalizeTimer);
    session.finalizeTimer = null;
  }

  private resetUtterance(session: SpeechInputSession): void {
    session.utteranceActive = false;
    session.utteranceBuffers = [];
    session.lastSpeechAt = null;
  }

  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();

      for (const [sessionId, session] of this.sessions.entries()) {
        if (now - session.lastActivityAt > STALE_SESSION_MS) {
          this.logger.log(`Cleaning up stale speech input session ${sessionId}`);
          void this.stopSession(sessionId);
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
