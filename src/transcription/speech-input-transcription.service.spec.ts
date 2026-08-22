import { ConfigService } from '@nestjs/config';
import type { SpeechInputChunkPayload } from '../websocket/websocket.types';
import { SpeechInputTranscriptionService } from './speech-input-transcription.service';

function createConfigService(overrides: Record<string, string | undefined> = {}): ConfigService {
  return {
    get: jest.fn((key: string) => {
      if (key in overrides) {
        return overrides[key];
      }
      if (key === 'FIREWORKS_API_KEY') return 'fw-test-value';
      return undefined;
    }),
  } as unknown as ConfigService;
}

async function flushAsyncWork(): Promise<void> {
  // The transcription queue chains several promises (fetch → json → callback),
  // so a couple of microtask turns are not enough under fake timers.
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

function createChunk(
  amplitude: number,
  overrides: Partial<SpeechInputChunkPayload> = {},
): SpeechInputChunkPayload {
  const sampleCount = 4800;
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = i % 2 === 0 ? amplitude : -amplitude;
  }

  return {
    sessionId: 'session-1',
    timestamp: Date.now(),
    duration: 0.2,
    sampleRate: 24000,
    channels: 1,
    samples: sampleCount,
    data: Buffer.from(samples.buffer).toString('base64'),
    ...overrides,
  };
}

describe('SpeechInputTranscriptionService', () => {
  let service: SpeechInputTranscriptionService;
  let fetchMock: jest.MockedFunction<typeof fetch>;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>;
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ text: 'hello world' }),
      text: async () => '',
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
    } as Response);
    global.fetch = fetchMock;
    service = new SpeechInputTranscriptionService(createConfigService());
  });

  afterEach(async () => {
    await service.stopSession('session-1').catch(() => undefined);
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  it('transcribes a finalized utterance and emits a final transcript event', async () => {
    jest.useFakeTimers();
    const callback = jest.fn();

    expect(service.startSession('session-1')).toBe(true);
    service.registerCallback('session-1', callback);

    service.processAudioChunk(createChunk(0.18));
    jest.advanceTimersByTime(950);
    await flushAsyncWork();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        text: 'hello world',
        isFinal: true,
      }),
    );
  });

  it('sends a multipart Fireworks request with the expected fields', async () => {
    jest.useFakeTimers();

    expect(service.startSession('session-1')).toBe(true);
    service.processAudioChunk(createChunk(0.18));
    jest.advanceTimersByTime(950);
    await flushAsyncWork();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://audio-prod.api.fireworks.ai/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer fw-test-value' },
        body: expect.any(FormData),
      }),
    );

    const [, request] = fetchMock.mock.calls[0] ?? [];
    const formData = request?.body as FormData;
    expect(formData.get('model')).toBe('whisper-v3');
    expect(formData.get('temperature')).toBe('0');
    expect(formData.get('vad_model')).toBe('silero');
    // Language hint is intentionally omitted so Whisper auto-detects the language.
    expect(formData.get('language')).toBeNull();
    expect(formData.get('file')).toBeInstanceOf(File);
  });

  it('ignores noise-only short utterances', async () => {
    jest.useFakeTimers();
    const callback = jest.fn();

    expect(service.startSession('session-1')).toBe(true);
    service.registerCallback('session-1', callback);

    service.processAudioChunk(createChunk(0.005));
    jest.advanceTimersByTime(950);
    await flushAsyncWork();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it('flushes a pending utterance on stop', async () => {
    const callback = jest.fn();

    expect(service.startSession('session-1')).toBe(true);
    service.registerCallback('session-1', callback);

    service.processAudioChunk(createChunk(0.2));
    await service.stopSession('session-1');
    await flushAsyncWork();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'hello world',
        isFinal: true,
      }),
    );
  });

  it('continues cleanly when Fireworks transcription fails', async () => {
    jest.useFakeTimers();
    const callback = jest.fn();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      text: async () => 'provider failed',
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({}),
      headers: new Headers(),
    } as Response);

    expect(service.startSession('session-1')).toBe(true);
    service.registerCallback('session-1', callback);

    service.processAudioChunk(createChunk(0.2));
    jest.advanceTimersByTime(950);
    await flushAsyncWork();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callback).not.toHaveBeenCalled();
    expect(service.hasSession('session-1')).toBe(true);
  });

  it('disables itself when no Fireworks API key is configured', () => {
    const noKeyService = new SpeechInputTranscriptionService(
      createConfigService({ FIREWORKS_API_KEY: undefined }),
    );

    expect(noKeyService.isAvailable()).toBe(false);
    expect(noKeyService.startSession('session-1')).toBe(false);
  });
});
