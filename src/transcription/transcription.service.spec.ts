export {};

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

/* oxlint-disable typescript/no-require-imports -- load after dependency mock */
const { TranscriptionService } =
  require('./transcription.service') as typeof import('./transcription.service');
/* oxlint-enable typescript/no-require-imports */

const processingFence = {
  meetingId: 'meeting-1',
  organizationId: 'org-1',
  processingGeneration: 1,
};

function withTransaction<T extends object>(db: T): T & { transaction: jest.Mock } {
  return Object.assign(db, {
    transaction: jest.fn(async (operation: (tx: T) => Promise<unknown>) => operation(db)),
  });
}

function createDbMock(redisAbsent = false) {
  const meetingRows = [
    {
      id: 'meeting-1',
      organizationId: 'org-1',
      activeProcessingGeneration: 1,
      status: 'PROCESSING',
    },
  ];
  let selectCall = 0;
  let persistedTranscription: Record<string, unknown> | null = null;
  const select = jest.fn(() => {
    selectCall += 1;
    const rows = redisAbsent
      ? selectCall === 2
        ? []
        : meetingRows
      : selectCall === 3 && persistedTranscription
        ? [persistedTranscription]
        : selectCall === 4
          ? []
          : meetingRows;
    const lockedRows = { for: jest.fn().mockResolvedValue(rows) };
    return {
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(() => lockedRows),
          orderBy: jest.fn(() => lockedRows),
        })),
      })),
    };
  });
  const insertValues = jest.fn((values: Record<string, unknown>) => ({
    onConflictDoNothing: jest.fn().mockReturnValue({
      returning: jest.fn().mockImplementation(async () => {
        persistedTranscription = { id: 'transcription-1', confidence: null, ...values };
        return [persistedTranscription];
      }),
    }),
  }));
  const insert = jest.fn().mockReturnValue({
    values: insertValues,
  });

  const db = withTransaction({ select, insert });
  return {
    db,
    insertValues,
  };
}

describe('TranscriptionService', () => {
  it('retries an initially empty transcript before saving', async () => {
    const drizzle = createDbMock();
    const transcriptStore = {
      getRedisTranscript: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue('[00:00:01] Me: hello'),
      getMetadata: jest.fn().mockResolvedValue({ startedAt: 1000, lastUpdatedAt: 2000 }),
      getStructuredChunks: jest.fn().mockResolvedValue([]),
      clearTranscript: jest.fn().mockResolvedValue(true),
    };
    const service = new TranscriptionService(
      drizzle as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );
    (service as unknown as { emptyTranscriptRetryAttempts: number }).emptyTranscriptRetryAttempts =
      1;
    (service as unknown as { emptyTranscriptRetryDelayMs: number }).emptyTranscriptRetryDelayMs = 1;

    const result = await service.processMeeting('meeting-1', 'org-1', processingFence);

    expect(result.wordCount).toBe(1);
    expect(transcriptStore.getRedisTranscript).toHaveBeenCalledTimes(3);
    expect(drizzle.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        fullText: '[00:00:01] Me: hello',
        wordCount: 1,
      }),
    );
  });

  it('saves an empty transcription after retry exhaustion', async () => {
    const drizzle = createDbMock(true);
    const transcriptStore = {
      getRedisTranscript: jest.fn().mockResolvedValue(null),
      getMetadata: jest.fn().mockResolvedValue(null),
      getStructuredChunks: jest.fn().mockResolvedValue([]),
      clearTranscript: jest.fn(),
    };
    const service = new TranscriptionService(
      drizzle as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );
    (service as unknown as { emptyTranscriptRetryAttempts: number }).emptyTranscriptRetryAttempts =
      1;
    (service as unknown as { emptyTranscriptRetryDelayMs: number }).emptyTranscriptRetryDelayMs = 1;

    const result = await service.processMeeting('meeting-1', 'org-1', processingFence);

    expect(result.wordCount).toBe(0);
    expect(transcriptStore.getRedisTranscript).toHaveBeenCalledTimes(2);
    expect(drizzle.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        fullText: '',
        wordCount: 0,
        modelUsed: 'none',
      }),
    );
    expect(transcriptStore.clearTranscript).not.toHaveBeenCalled();
  });

  it('returns an existing transcription when a workflow retry hits the unique meeting row', async () => {
    const meeting = {
      id: 'meeting-1',
      organizationId: 'org-1',
      activeProcessingGeneration: 1,
      status: 'PROCESSING',
    };
    const existing = {
      id: 'transcription-existing',
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      fullText: '[00:00:01] Me: already saved',
      language: 'en',
      confidence: null,
      wordCount: 2,
      durationSeconds: 1,
      modelUsed: 'deepgram-nova-3',
    };
    const select = jest
      .fn()
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([meeting]) })),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([existing]) })),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            orderBy: jest.fn(() => ({ for: jest.fn().mockResolvedValue([]) })),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([meeting]) })),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([existing]) })),
          }),
        }),
      })
      .mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            orderBy: jest.fn(() => ({ for: jest.fn().mockResolvedValue([]) })),
          }),
        }),
      });
    const insertValues = jest.fn().mockReturnValue({
      onConflictDoNothing: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([]),
      }),
    });
    const db = withTransaction({
      select,
      insert: jest.fn().mockReturnValue({
        values: insertValues,
      }),
    });
    const drizzle = { db };
    const transcriptStore = {
      getRedisTranscript: jest.fn().mockResolvedValue('[00:00:01] Me: already saved'),
      getMetadata: jest.fn().mockResolvedValue({ startedAt: 1000, lastUpdatedAt: 2000 }),
      getStructuredChunks: jest.fn().mockResolvedValue([]),
      clearTranscript: jest.fn().mockResolvedValue(true),
    };
    const service = new TranscriptionService(
      drizzle as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );

    const result = await service.processMeeting('meeting-1', 'org-1', processingFence);

    expect(result.id).toBe('transcription-existing');
    expect(result.fullText).toBe('[00:00:01] Me: already saved');
    expect(result.wordCount).toBe(2);
    expect(transcriptStore.clearTranscript).toHaveBeenCalledWith(
      'meeting-1',
      '[00:00:01] Me: already saved',
    );
  });

  it('persists the Soniox model and dominant detected language from structured chunks', async () => {
    const insertedTranscription = {
      id: 'transcription-1',
      organizationId: 'org-1',
      meetingId: 'meeting-1',
      fullText: '[00:00:01] Speaker 1: سلام دنیا\n[00:00:02] Speaker 2: hello\n',
      language: 'fa',
      confidence: null,
      wordCount: 3,
      durationSeconds: 2,
      modelUsed: 'soniox-stt-rt-v5',
    };
    const transcriptionValues = jest.fn().mockReturnValue({
      onConflictDoNothing: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([insertedTranscription]),
      }),
    });
    const segmentValues = jest.fn().mockResolvedValue(undefined);
    let selectCall = 0;
    let insertCall = 0;
    const db = withTransaction({
      select: jest.fn(() => {
        selectCall += 1;
        if (selectCall === 1) {
          return {
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn(() => ({
                  for: jest.fn().mockResolvedValue([
                    {
                      id: 'meeting-1',
                      organizationId: 'org-1',
                      activeProcessingGeneration: 1,
                      status: 'PROCESSING',
                      createdBy: null,
                    },
                  ]),
                })),
              }),
            }),
          };
        }
        if (selectCall === 3) {
          return {
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn(() => ({
                  for: jest.fn().mockResolvedValue([{ id: 'meeting-1' }]),
                })),
              }),
            }),
          };
        }
        if (selectCall === 4) {
          return {
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn(() => ({
                  for: jest.fn().mockResolvedValue([insertedTranscription]),
                })),
              }),
            }),
          };
        }
        if (selectCall === 5) {
          return {
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                orderBy: jest.fn(() => ({
                  for: jest.fn().mockResolvedValue([
                    {
                      text: 'سلام دنیا',
                      startTime: 1,
                      endTime: 2,
                      speakerLabel: 'them-0',
                      speakerDisplayName: null,
                      confidence: null,
                    },
                    {
                      text: 'hello',
                      startTime: 2,
                      endTime: 3,
                      speakerLabel: 'them-1',
                      speakerDisplayName: null,
                      confidence: null,
                    },
                  ]),
                })),
              }),
            }),
          };
        }
        return {
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([]),
          }),
        };
      }),
      insert: jest.fn(() => {
        insertCall += 1;
        return {
          values: insertCall === 1 ? transcriptionValues : segmentValues,
        };
      }),
    });
    const drizzle = { db };
    const transcriptStore = {
      getRedisTranscript: jest
        .fn()
        .mockResolvedValue('[00:00:01] Speaker 1: سلام دنیا hello'),
      getMetadata: jest.fn().mockResolvedValue({
        startedAt: 1000,
        lastUpdatedAt: 3000,
        providerModel: 'soniox-stt-rt-v5',
      }),
      getStructuredChunks: jest.fn().mockResolvedValue([
        {
          text: 'سلام دنیا',
          speaker: 'them-0',
          startTime: 1,
          endTime: 2,
          source: 'system',
          timestamp: 1000,
          providerModel: 'soniox-stt-rt-v5',
          language: 'fa',
        },
        {
          text: 'hello',
          speaker: 'them-1',
          startTime: 2,
          endTime: 3,
          source: 'system',
          timestamp: 2000,
          providerModel: 'soniox-stt-rt-v5',
          language: 'en',
        },
      ]),
      clearTranscript: jest.fn().mockResolvedValue(true),
    };
    const service = new TranscriptionService(
      drizzle as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );

    await service.processMeeting('meeting-1', 'org-1', processingFence);

    expect(transcriptionValues).toHaveBeenCalledWith(
      expect.objectContaining({
        modelUsed: 'soniox-stt-rt-v5',
        language: 'fa',
      }),
    );
    expect(segmentValues).toHaveBeenCalledTimes(1);
  });

  it('keeps Redis intact when the generation changes after transactional persistence', async () => {
    const meeting = {
      id: 'meeting-1',
      organizationId: 'org-1',
      activeProcessingGeneration: 1,
      status: 'PROCESSING',
    };
    const select = jest
      .fn()
      .mockReturnValueOnce({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([meeting]) })),
          })),
        })),
      })
      .mockReturnValueOnce({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([]) })),
          })),
        })),
      });
    const insert = jest.fn(() => ({
      values: jest.fn((values: Record<string, unknown>) => ({
        onConflictDoNothing: jest.fn(() => ({
          returning: jest.fn().mockResolvedValue([
            { id: 'transcription-1', confidence: null, ...values },
          ]),
        })),
      })),
    }));
    const db = withTransaction({ select, insert });
    const transcriptStore = {
      getRedisTranscript: jest.fn().mockResolvedValue('[00:00:01] Me: hello'),
      getMetadata: jest.fn().mockResolvedValue(null),
      getStructuredChunks: jest.fn().mockResolvedValue([]),
      clearTranscript: jest.fn(),
    };
    const service = new TranscriptionService(
      { db } as never,
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );

    await expect(
      service.processMeeting('meeting-1', 'org-1', processingFence),
    ).rejects.toMatchObject({ name: 'SupersededMeetingProcessingError' });
    expect(transcriptStore.clearTranscript).not.toHaveBeenCalled();
  });

  it('clears Redis after persist even when Postgres coerces segment floats', async () => {
    const insertedTranscription = {
      id: 'transcription-1',
      organizationId: 'org-1',
      meetingId: 'meeting-1',
      fullText: '[00:00:01] Me: hello',
      language: 'en',
      confidence: null,
      wordCount: 1,
      durationSeconds: 1.2300000190734863,
      modelUsed: 'soniox-stt-rt-v5',
    };
    const transcriptionValues = jest.fn().mockReturnValue({
      onConflictDoNothing: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([insertedTranscription]),
      }),
    });
    const segmentValues = jest.fn().mockResolvedValue(undefined);
    let selectCall = 0;
    let insertCall = 0;
    const db = withTransaction({
      select: jest.fn(() => {
        selectCall += 1;
        if (selectCall === 1 || selectCall === 3) {
          return {
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn(() => ({
                  for: jest.fn().mockResolvedValue([
                    {
                      id: 'meeting-1',
                      organizationId: 'org-1',
                      activeProcessingGeneration: 1,
                      status: 'PROCESSING',
                      createdBy: null,
                    },
                  ]),
                })),
              }),
            }),
          };
        }
        if (selectCall === 4) {
          return {
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn(() => ({
                  for: jest.fn().mockResolvedValue([{ id: insertedTranscription.id }]),
                })),
              }),
            }),
          };
        }
        return {
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([]),
          }),
        };
      }),
      insert: jest.fn(() => {
        insertCall += 1;
        return {
          values: insertCall === 1 ? transcriptionValues : segmentValues,
        };
      }),
    });
    const transcriptStore = {
      getRedisTranscript: jest.fn().mockResolvedValue('[00:00:01] Me: hello'),
      getMetadata: jest.fn().mockResolvedValue({
        startedAt: 1000,
        lastUpdatedAt: 2230,
        providerModel: 'soniox-stt-rt-v5',
      }),
      getStructuredChunks: jest.fn().mockResolvedValue([
        {
          text: 'hello',
          speaker: 'me',
          startTime: 1.23,
          endTime: 2.47,
          source: 'system',
          timestamp: 1000,
          providerModel: 'soniox-stt-rt-v5',
        },
      ]),
      clearTranscript: jest.fn().mockResolvedValue(true),
    };
    const service = new TranscriptionService(
      { db } as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );

    await expect(
      service.processMeeting('meeting-1', 'org-1', processingFence),
    ).resolves.toMatchObject({ id: 'transcription-1', wordCount: 1 });
    expect(transcriptStore.clearTranscript).toHaveBeenCalledWith(
      'meeting-1',
      '[00:00:01] Me: hello',
    );
  });

  it('returns the fenced database transcription when Redis is absent', async () => {
    const meeting = {
      id: 'meeting-1',
      organizationId: 'org-1',
      activeProcessingGeneration: 1,
      status: 'PROCESSING',
    };
    const existing = {
      id: 'transcription-existing',
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      fullText: 'Persisted transcript',
      language: 'en',
      confidence: null,
      wordCount: 2,
      durationSeconds: 1,
      modelUsed: 'deepgram-nova-3',
      source: 'LEGACY',
    };
    const rows = [[meeting], [existing], []];
    const select = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => {
          const selected = rows.shift() ?? [];
          return {
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue(selected) })),
            orderBy: jest.fn(() => ({ for: jest.fn().mockResolvedValue(selected) })),
          };
        }),
      })),
    }));
    const db = withTransaction({ select, insert: jest.fn() });
    const transcriptStore = {
      getRedisTranscript: jest.fn().mockResolvedValue(null),
      getMetadata: jest.fn(),
      getStructuredChunks: jest.fn(),
      clearTranscript: jest.fn(),
    };
    const service = new TranscriptionService({ db } as never, transcriptStore as never);
    (service as unknown as { emptyTranscriptRetryAttempts: number }).emptyTranscriptRetryAttempts =
      0;

    await expect(
      service.processMeeting('meeting-1', 'org-1', processingFence),
    ).resolves.toMatchObject({
      id: 'transcription-existing',
      fullText: 'Persisted transcript',
      wordCount: 2,
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(transcriptStore.getMetadata).not.toHaveBeenCalled();
  });

  it('throws a retryable error when compare-delete sees a newer Redis snapshot', async () => {
    const drizzle = createDbMock();
    const transcriptStore = {
      getRedisTranscript: jest.fn().mockResolvedValue('[00:00:01] Me: hello'),
      getMetadata: jest.fn().mockResolvedValue(null),
      getStructuredChunks: jest.fn().mockResolvedValue([]),
      clearTranscript: jest.fn().mockResolvedValue(false),
    };
    const service = new TranscriptionService(drizzle as never, transcriptStore as never);

    await expect(
      service.processMeeting('meeting-1', 'org-1', processingFence),
    ).rejects.toMatchObject({ name: 'TranscriptSnapshotChangedError' });
  });

  it('replaces a mismatched legacy snapshot under the active generation lock', async () => {
    const meeting = {
      id: 'meeting-1',
      organizationId: 'org-1',
      activeProcessingGeneration: 1,
      status: 'PROCESSING',
    };
    const existing = {
      id: 'transcription-existing',
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      fullText: 'Older snapshot',
      language: 'en',
      confidence: null,
      wordCount: 2,
      durationSeconds: 1,
      modelUsed: 'deepgram-nova-3',
      source: 'LEGACY',
      processedAt: new Date('2026-09-09T00:00:00.000Z'),
      createdAt: new Date('2026-09-09T00:00:00.000Z'),
      updatedAt: new Date('2026-09-09T00:00:00.000Z'),
    };
    const rows = [[meeting], [existing], []];
    const select = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => {
          const selected = rows.shift() ?? [];
          return {
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue(selected) })),
            orderBy: jest.fn(() => ({ for: jest.fn().mockResolvedValue(selected) })),
          };
        }),
      })),
    }));
    const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) }));
    const deleteWhere = jest.fn().mockResolvedValue(undefined);
    const db = withTransaction({
      select,
      insert: jest.fn(() => ({
        values: jest.fn(() => ({
          onConflictDoNothing: jest.fn(() => ({
            returning: jest.fn().mockResolvedValue([]),
          })),
        })),
      })),
      update: jest.fn(() => ({ set: updateSet })),
      delete: jest.fn(() => ({ where: deleteWhere })),
    });
    const service = new TranscriptionService({ db } as never, {} as never);
    const persist = (
      service as unknown as {
        persistTranscriptionForGeneration(
          fence: typeof processingFence,
          input: {
            transcription: Record<string, unknown>;
            chunks: [];
          },
        ): Promise<{ transcription: { fullText: string } }>;
      }
    ).persistTranscriptionForGeneration.bind(service);

    await expect(
      persist(processingFence, {
        transcription: {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          fullText: 'Newer exact snapshot',
          language: 'en',
          wordCount: 3,
          durationSeconds: 2,
          processedAt: new Date('2026-09-09T00:01:00.000Z'),
          modelUsed: 'deepgram-nova-3',
        },
        chunks: [],
      }),
    ).resolves.toMatchObject({
      transcription: { fullText: 'Newer exact snapshot' },
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ fullText: 'Newer exact snapshot', wordCount: 3 }),
    );
    expect(deleteWhere).toHaveBeenCalledTimes(1);
  });

  it('never replaces a canonical Recall transcription', async () => {
    const meeting = {
      id: 'meeting-1',
      organizationId: 'org-1',
      activeProcessingGeneration: 1,
      status: 'PROCESSING',
    };
    const canonical = {
      id: 'transcription-canonical',
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      fullText: 'Canonical Recall transcript',
      language: 'en',
      confidence: null,
      wordCount: 3,
      durationSeconds: 2,
      modelUsed: null,
      source: 'RECALL_CANONICAL',
    };
    const rows = [[meeting], [canonical]];
    const select = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(() => ({
            for: jest.fn().mockResolvedValue(rows.shift() ?? []),
          })),
        })),
      })),
    }));
    const update = jest.fn();
    const deleteRows = jest.fn();
    const db = withTransaction({
      select,
      insert: jest.fn(() => ({
        values: jest.fn(() => ({
          onConflictDoNothing: jest.fn(() => ({
            returning: jest.fn().mockResolvedValue([]),
          })),
        })),
      })),
      update,
      delete: deleteRows,
    });
    const service = new TranscriptionService({ db } as never, {} as never);
    const persist = (
      service as unknown as {
        persistTranscriptionForGeneration(
          fence: typeof processingFence,
          input: {
            transcription: Record<string, unknown>;
            chunks: [];
          },
        ): Promise<{ transcription: { source: string }; shouldClearRedis: boolean }>;
      }
    ).persistTranscriptionForGeneration.bind(service);

    await expect(
      persist(processingFence, {
        transcription: {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          fullText: 'Local snapshot',
          processedAt: new Date(),
        },
        chunks: [],
      }),
    ).resolves.toMatchObject({
      transcription: { source: 'RECALL_CANONICAL' },
      shouldClearRedis: false,
    });
    expect(update).not.toHaveBeenCalled();
    expect(deleteRows).not.toHaveBeenCalled();
  });
});
