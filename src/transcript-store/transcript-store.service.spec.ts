export {};

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

/* oxlint-disable typescript/no-require-imports -- load after the ESM dependency mock */
const { TranscriptStoreService } =
  require('./transcript-store.service') as typeof import('./transcript-store.service');
/* oxlint-enable typescript/no-require-imports */

describe('TranscriptStoreService provider metadata', () => {
  it('stores provider model and detected language without changing the transcript shape', async () => {
    const redis = {
      append: jest.fn().mockResolvedValue(undefined),
      expire: jest.fn().mockResolvedValue(undefined),
      lpushJSON: jest.fn().mockResolvedValue(undefined),
      hset: jest.fn().mockResolvedValue(undefined),
      hget: jest.fn().mockResolvedValue(null),
      hincrby: jest.fn().mockResolvedValue(1),
    };
    const service = new TranscriptStoreService(redis as never, {} as never);

    await service.appendChunk({
      meetingId: 'meeting-1',
      text: 'سلام world',
      speaker: 'them-0',
      startTime: 10,
      endTime: 11,
      confidence: 0.9,
      source: 'system',
      timestamp: 1_700_000_000_000,
      isFinal: true,
      provider: 'soniox',
      model: 'stt-rt-v5',
      providerModel: 'soniox-stt-rt-v5',
      language: 'fa',
    });

    expect(redis.lpushJSON).toHaveBeenCalledWith(
      'transcript:meeting-1:chunks',
      expect.objectContaining({
        text: 'سلام world',
        speaker: 'them-0',
        provider: 'soniox',
        model: 'stt-rt-v5',
        providerModel: 'soniox-stt-rt-v5',
        language: 'fa',
      }),
    );
    expect(redis.hset).toHaveBeenCalledWith(
      'transcript:meeting-1:meta',
      'providerModel',
      'soniox-stt-rt-v5',
    );
    expect(redis.hset).toHaveBeenCalledWith('transcript:meeting-1:meta', 'provider', 'soniox');
    expect(redis.hset).toHaveBeenCalledWith('transcript:meeting-1:meta', 'model', 'stt-rt-v5');
    expect(redis.hset).toHaveBeenCalledWith('transcript:meeting-1:meta', 'detectedLanguage', 'fa');
  });

  it('reads provider model from existing Redis metadata', async () => {
    const redis = {
      hgetall: jest.fn().mockResolvedValue({
        meetingId: 'meeting-1',
        startedAt: '1000',
        lastUpdatedAt: '2000',
        chunkCount: '2',
        provider: 'soniox',
        model: 'stt-rt-v5',
        providerModel: 'soniox-stt-rt-v5',
        detectedLanguage: 'fa',
      }),
    };
    const service = new TranscriptStoreService(redis as never, {} as never);

    await expect(service.getMetadata('meeting-1')).resolves.toEqual({
      meetingId: 'meeting-1',
      startedAt: 1000,
      lastUpdatedAt: 2000,
      chunkCount: 2,
      provider: 'soniox',
      model: 'stt-rt-v5',
      providerModel: 'soniox-stt-rt-v5',
      detectedLanguage: 'fa',
    });
  });

  it('reads the active Redis snapshot without falling back to the database', async () => {
    const redis = {
      get: jest.fn().mockResolvedValue(null),
    };
    const drizzle = {
      db: {
        select: jest.fn(),
      },
    };
    const service = new TranscriptStoreService(redis as never, drizzle as never);

    await expect(service.getRedisTranscript('meeting-1')).resolves.toBeNull();
    expect(redis.get).toHaveBeenCalledWith('transcript:meeting-1:text');
    expect(drizzle.db.select).not.toHaveBeenCalled();
  });

  it('clears only the exact transcript snapshot persisted by the generation', async () => {
    const redis = {
      deleteKeysIfStringValue: jest.fn().mockResolvedValue(true),
    };
    const service = new TranscriptStoreService(redis as never, {} as never);

    await expect(
      service.clearTranscript('meeting-1', '[00:00:01] You: hello'),
    ).resolves.toBe(true);
    expect(redis.deleteKeysIfStringValue).toHaveBeenCalledWith(
      'transcript:meeting-1:text',
      '[00:00:01] You: hello',
      ['transcript:meeting-1:meta', 'transcript:meeting-1:chunks'],
    );
  });
});
