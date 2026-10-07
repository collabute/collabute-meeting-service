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

describe('RealtimeTranscriptionService static language', () => {
  it('opens the monolingual Nova-3 Persian model for a flagged fa route', async () => {
    const handlers = new Map<string, (...args: never[]) => void>();
    const connection = {
      on: jest.fn((event: string, handler: (...args: never[]) => void) =>
        handlers.set(event, handler),
      ),
      connect: jest.fn(),
      waitForOpen: jest.fn().mockResolvedValue(undefined),
      sendMedia: jest.fn(),
      sendCloseStream: jest.fn(() => handlers.get('close')?.()),
      close: jest.fn(),
    };
    mockConnect.mockResolvedValue(connection);

    const service = new RealtimeTranscriptionService(
      {
        get: jest.fn((key: string) => (key === 'DEEPGRAM_API_KEY' ? 'test-key' : undefined)),
      } as never,
      { appendChunk: jest.fn().mockResolvedValue(undefined) } as never,
      { isEnabled: jest.fn().mockReturnValue(false) } as never,
      { isEnabled: jest.fn().mockReturnValue(false), info: jest.fn(), error: jest.fn() } as never,
    );

    try {
      await service.processAudioChunk({
        meetingId: 'meeting-1',
        organizationId: 'org-fa',
        transcriptionLanguage: 'fa',
        sequenceNumber: 1,
        source: 'microphone',
        timestamp: 1,
        duration: 0.1,
        sampleRate: 16000,
        channels: 1,
        samples: 1,
        data: Buffer.from(new Float32Array([0.1]).buffer).toString('base64'),
      });

      expect(mockConnect).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'nova-3', language: 'fa', mip_opt_out: 'true' }),
      );
    } finally {
      await service.onModuleDestroy();
    }
  });
});
