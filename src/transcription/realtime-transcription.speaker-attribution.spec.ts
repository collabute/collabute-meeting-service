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

describe('RealtimeTranscriptionService browser speaker attribution', () => {
  it('splits a Deepgram final at word boundaries and keeps diarization plus display names', async () => {
    const handlers = new Map<string, (data?: unknown) => void>();
    const connection = {
      on: jest.fn((event: string, handler: (data?: unknown) => void) =>
        handlers.set(event, handler),
      ),
      connect: jest.fn(),
      waitForOpen: jest.fn().mockResolvedValue(undefined),
      sendMedia: jest.fn(),
      sendCloseStream: jest.fn(() => handlers.get('close')?.()),
      close: jest.fn(),
    };
    mockConnect.mockResolvedValue(connection);
    const appendChunk = jest.fn().mockResolvedValue(undefined);
    const resolveDisplayName = jest
      .fn()
      .mockResolvedValueOnce('Alice')
      .mockResolvedValueOnce('Bob');
    const service = new RealtimeTranscriptionService(
      {
        get: jest.fn((key: string) => (key === 'DEEPGRAM_API_KEY' ? 'test-key' : undefined)),
      } as never,
      { appendChunk } as never,
      { isEnabled: jest.fn().mockReturnValue(false) } as never,
      { isEnabled: jest.fn().mockReturnValue(false), info: jest.fn(), error: jest.fn() } as never,
      { resolveDisplayName } as never,
    );
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback);

    try {
      await service.processAudioChunk({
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
      handlers.get('message')?.({
        type: 'Results',
        is_final: true,
        channel: {
          alternatives: [
            {
              transcript: 'Hello Alice. Hi!',
              confidence: 0.95,
              words: [
                { word: 'Hello', punctuated_word: 'Hello', start: 1, end: 1.3, speaker: 0 },
                { word: 'Alice', punctuated_word: 'Alice.', start: 1.4, end: 1.8, speaker: 0 },
                { word: 'Hi', punctuated_word: 'Hi!', start: 1.9, end: 2.2, speaker: 1 },
              ],
            },
          ],
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(callback.mock.calls.map(([payload]) => payload)).toEqual([
        expect.objectContaining({
          text: 'Hello Alice.',
          speaker: 'them-0',
          speakerDisplayName: 'Alice',
        }),
        expect.objectContaining({
          text: 'Hi!',
          speaker: 'them-1',
          speakerDisplayName: 'Bob',
        }),
      ]);
      expect(appendChunk).toHaveBeenCalledTimes(2);
    } finally {
      await service.onModuleDestroy();
    }
  });
});
