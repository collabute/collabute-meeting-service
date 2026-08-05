export {};

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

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

describe('RealtimeTranscriptionService lifecycle analytics', () => {
  it('captures opened/closed once per logical session despite transport reconnects', async () => {
    const handlers = new Map<string, (data?: unknown) => void>();
    const connection = {
      on: jest.fn((event: string, handler: (data?: unknown) => void) =>
        handlers.set(event, handler),
      ),
      connect: jest.fn(),
      waitForOpen: jest.fn().mockResolvedValue(undefined),
      sendMedia: jest.fn(),
      sendCloseStream: jest.fn(),
      close: jest.fn(),
    };
    mockConnect.mockResolvedValue(connection);

    const captureEvent = jest.fn();
    const service = new RealtimeTranscriptionService(
      {
        get: jest.fn((key: string) => (key === 'DEEPGRAM_API_KEY' ? 'test-key' : undefined)),
      } as never,
      { appendChunk: jest.fn().mockResolvedValue(undefined) } as never,
      { isEnabled: jest.fn().mockReturnValue(true), captureEvent } as never,
      { isEnabled: jest.fn().mockReturnValue(false), info: jest.fn(), error: jest.fn() } as never,
    );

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

      // Simulate the Deepgram SDK reconnecting the transport socket many times.
      for (let i = 0; i < 25; i++) {
        handlers.get('open')?.();
        handlers.get('close')?.();
      }

      const opened = captureEvent.mock.calls.filter(
        ([event]) => event === 'deepgram_session_opened',
      );
      const closed = captureEvent.mock.calls.filter(
        ([event]) => event === 'deepgram_session_closed',
      );
      expect(opened).toHaveLength(1);
      expect(closed).toHaveLength(1);
    } finally {
      await service.onModuleDestroy();
    }
  });
});
