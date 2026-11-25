export {};

let id = 0;
jest.mock('@paralleldrive/cuid2', () => ({ createId: () => `segment-${++id}` }));

const mockConnect = jest.fn();
jest.mock('@deepgram/sdk', () => ({
  DeepgramClient: jest.fn().mockImplementation(() => ({
    listen: { v1: { connect: mockConnect } },
  })),
}));

/* oxlint-disable typescript/no-require-imports -- load after dependency mocks */
const { RealtimeTranscriptionService } =
  require('./realtime-transcription.service') as typeof import('./realtime-transcription.service');
/* oxlint-enable typescript/no-require-imports */

function fakeConnection() {
  const handlers = new Map<string, (data?: unknown) => void>();
  return {
    handlers,
    on: jest.fn((event: string, handler: (data?: unknown) => void) => handlers.set(event, handler)),
    connect: jest.fn(),
    waitForOpen: jest.fn().mockResolvedValue(undefined),
    sendMedia: jest.fn(),
    sendCloseStream: jest.fn(() => handlers.get('close')?.()),
    close: jest.fn(),
  };
}

function setup(resolveLiveSpeakerName: jest.Mock) {
  const appendChunk = jest.fn().mockResolvedValue(undefined);
  const service = new RealtimeTranscriptionService(
    {
      get: jest.fn((key: string) => (key === 'DEEPGRAM_API_KEY' ? 'test-key' : undefined)),
    } as never,
    { appendChunk } as never,
    { isEnabled: jest.fn().mockReturnValue(false) } as never,
    { isEnabled: jest.fn().mockReturnValue(false), info: jest.fn(), error: jest.fn() } as never,
    { resolveLiveSpeakerName } as never,
  );
  const callback = jest.fn();
  service.registerCallback('meeting-1', callback);
  const sendChunk = () =>
    service.processAudioChunk({
      meetingId: 'meeting-1',
      sequenceNumber: 1,
      source: 'system',
      timestamp: Date.now(),
      duration: 0.1,
      sampleRate: 16000,
      channels: 1,
      samples: 1,
      data: Buffer.from(new Float32Array([0.1]).buffer).toString('base64'),
    });
  return { service, callback, appendChunk, sendChunk };
}

function finalResult(words: Array<{ word: string; start: number; end: number; speaker: number }>) {
  return {
    type: 'Results',
    is_final: true,
    channel: {
      alternatives: [
        {
          transcript: words.map((word) => word.word).join(' '),
          confidence: 0.95,
          words: words.map((word) => ({ ...word, punctuated_word: word.word })),
        },
      ],
    },
  };
}

describe('RealtimeTranscriptionService speaker attribution', () => {
  it('splits a Deepgram final at word boundaries and keeps diarization plus display names', async () => {
    const connection = fakeConnection();
    mockConnect.mockResolvedValue(connection);
    const { service, callback, appendChunk, sendChunk } = setup(
      jest
        .fn()
        .mockResolvedValueOnce({ name: 'Alice', override: false })
        .mockResolvedValueOnce({ name: 'Bob', override: true }),
    );

    try {
      await sendChunk();
      connection.handlers.get('message')?.(
        finalResult([
          { word: 'Hello', start: 1, end: 1.3, speaker: 0 },
          { word: 'Alice.', start: 1.4, end: 1.8, speaker: 0 },
          { word: 'Hi!', start: 1.9, end: 2.2, speaker: 1 },
        ]),
      );
      await new Promise((resolve) => setImmediate(resolve));

      const payloads = callback.mock.calls.map(([payload]) => payload);
      expect(payloads).toEqual([
        expect.objectContaining({
          text: 'Hello Alice.',
          speaker: 'them-0',
          speakerDisplayName: 'Alice',
        }),
        expect.objectContaining({
          text: 'Hi!',
          speaker: 'them-1',
          speakerDisplayName: 'Bob',
          speakerNameOverride: true,
        }),
      ]);
      expect(payloads[0]).not.toHaveProperty('speakerNameOverride');
      expect(appendChunk).toHaveBeenCalledTimes(2);
    } finally {
      await service.onModuleDestroy();
    }
  });

  it('gives voices on a reconnected socket new labels, so one label never covers two people', async () => {
    const first = fakeConnection();
    const second = fakeConnection();
    mockConnect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const resolveLiveSpeakerName = jest.fn().mockResolvedValue(null);
    const { service, callback, sendChunk } = setup(resolveLiveSpeakerName);

    try {
      await sendChunk();
      first.handlers.get('message')?.(
        finalResult([
          { word: 'One', start: 1, end: 1.5, speaker: 0 },
          { word: 'Two', start: 2, end: 2.5, speaker: 1 },
        ]),
      );
      await new Promise((resolve) => setImmediate(resolve));
      first.handlers.get('close')?.();

      await sendChunk();
      second.handlers.get('message')?.(
        finalResult([
          { word: 'Three', start: 1, end: 1.5, speaker: 0 },
          { word: 'Four', start: 2, end: 2.5, speaker: 1 },
        ]),
      );
      await new Promise((resolve) => setImmediate(resolve));
      second.handlers.get('message')?.(
        finalResult([{ word: 'Five', start: 3, end: 3.5, speaker: 0 }]),
      );
      await new Promise((resolve) => setImmediate(resolve));

      expect(callback.mock.calls.map(([payload]) => [payload.text, payload.speaker])).toEqual([
        ['One', 'them-0'],
        ['Two', 'them-1'],
        ['Three', 'them-2'],
        ['Four', 'them-3'],
        ['Five', 'them-2'],
      ]);
      expect(resolveLiveSpeakerName).toHaveBeenCalledWith(
        expect.objectContaining({ speaker: 'them-2', source: 'system' }),
      );
    } finally {
      await service.onModuleDestroy();
    }
  });
});
