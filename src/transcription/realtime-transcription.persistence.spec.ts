jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

/* oxlint-disable typescript/no-require-imports -- load after the ESM dependency mock */
const { RealtimeTranscriptionService } =
  require('./realtime-transcription.service') as typeof import('./realtime-transcription.service');
const { XaiRealtimeTranscriptionService } =
  require('./xai-realtime-transcription.service') as typeof import('./xai-realtime-transcription.service');
/* oxlint-enable typescript/no-require-imports */

const chunk = {
  meetingId: 'meeting-1',
  text: 'final words',
  speaker: 'me' as const,
  startTime: 1,
  endTime: 2,
  confidence: 1,
  isFinal: true,
  source: 'microphone' as const,
  timestamp: 1,
};

describe.each([
  ['deepgram', RealtimeTranscriptionService],
  ['xai', XaiRealtimeTranscriptionService],
] as const)('%s generation persistence fence', (_provider, Provider) => {
  it('drops a stale positive generation before durable transcript persistence', async () => {
    const transcriptStore = { appendChunk: jest.fn().mockResolvedValue(undefined) };
    const service = new Provider(
      { get: jest.fn().mockReturnValue(undefined) } as never,
      transcriptStore as never,
      { isEnabled: jest.fn().mockReturnValue(false) } as never,
      { info: jest.fn(), error: jest.fn() } as never,
    );
    const internal = service as unknown as {
      storeTranscriptChunkIfCurrent: (value: typeof chunk, generation: number) => Promise<void>;
    };

    await internal.storeTranscriptChunkIfCurrent(chunk, 1);

    expect(transcriptStore.appendChunk).not.toHaveBeenCalled();
  });

  it('persists only when the current generation fence accepts it', async () => {
    const transcriptStore = { appendChunk: jest.fn().mockResolvedValue(undefined) };
    const service = new Provider(
      { get: jest.fn().mockReturnValue(undefined) } as never,
      transcriptStore as never,
      { isEnabled: jest.fn().mockReturnValue(false) } as never,
      { info: jest.fn(), error: jest.fn() } as never,
    );
    service.registerCallback('meeting-1', jest.fn(), 1, async () => true);
    const internal = service as unknown as {
      storeTranscriptChunkIfCurrent: (value: typeof chunk, generation: number) => Promise<void>;
    };

    await internal.storeTranscriptChunkIfCurrent(chunk, 1);

    expect(transcriptStore.appendChunk).toHaveBeenCalledTimes(1);
  });
});
