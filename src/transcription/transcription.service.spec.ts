export {};

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

/* oxlint-disable typescript/no-require-imports -- load after dependency mock */
const { TranscriptionService } =
  require('./transcription.service') as typeof import('./transcription.service');
/* oxlint-enable typescript/no-require-imports */

function createDbMock() {
  const selectLimit = jest.fn().mockResolvedValue([
    {
      id: 'meeting-1',
      organizationId: 'org-1',
    },
  ]);
  const select = jest.fn().mockReturnValue({
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        limit: selectLimit,
      }),
    }),
  });
  const insertValues = jest.fn().mockReturnValue({
    returning: jest.fn().mockResolvedValue([
      {
        id: 'transcription-1',
      },
    ]),
  });
  const insert = jest.fn().mockReturnValue({
    values: insertValues,
  });

  return {
    db: {
      select,
      insert,
    },
    insertValues,
  };
}

describe('TranscriptionService', () => {
  it('retries an initially empty transcript before saving', async () => {
    const drizzle = createDbMock();
    const transcriptStore = {
      getTranscript: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('[00:00:01] Me: hello'),
      getMetadata: jest.fn().mockResolvedValue({ startedAt: 1000, lastUpdatedAt: 2000 }),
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

    const result = await service.processMeeting('meeting-1', 'org-1');

    expect(result.wordCount).toBe(1);
    expect(transcriptStore.getTranscript).toHaveBeenCalledTimes(2);
    expect(drizzle.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        fullText: '[00:00:01] Me: hello',
        wordCount: 1,
      }),
    );
  });

  it('saves an empty transcription after retry exhaustion', async () => {
    const drizzle = createDbMock();
    const transcriptStore = {
      getTranscript: jest.fn().mockResolvedValue(null),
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

    const result = await service.processMeeting('meeting-1', 'org-1');

    expect(result.wordCount).toBe(0);
    expect(transcriptStore.getTranscript).toHaveBeenCalledTimes(2);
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
    const meetingLimit = jest.fn().mockResolvedValue([
      {
        id: 'meeting-1',
        organizationId: 'org-1',
      },
    ]);
    const existingLimit = jest.fn().mockResolvedValue([
      {
        transcriptions: {
          id: 'transcription-existing',
          meetingId: 'meeting-1',
          fullText: '[00:00:01] Me: already saved',
          language: 'en',
          confidence: null,
          wordCount: 2,
          durationSeconds: 1,
        },
        meetings: {
          organizationId: 'org-1',
        },
      },
    ]);
    const select = jest
      .fn()
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: meetingLimit,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          innerJoin: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: existingLimit,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([]),
        }),
      });
    const insertValues = jest.fn().mockReturnValue({
      returning: jest.fn().mockRejectedValue({ code: '23505' }),
    });
    const drizzle = {
      db: {
        select,
        insert: jest.fn().mockReturnValue({
          values: insertValues,
        }),
      },
    };
    const transcriptStore = {
      getTranscript: jest.fn().mockResolvedValue('[00:00:01] Me: already saved'),
      getMetadata: jest.fn().mockResolvedValue({ startedAt: 1000, lastUpdatedAt: 2000 }),
      getStructuredChunks: jest.fn().mockResolvedValue([]),
      clearTranscript: jest.fn(),
    };
    const reconcileMeeting = jest.fn().mockResolvedValue(1);
    const service = new TranscriptionService(
      drizzle as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
      {
        reconcileMeeting,
      } as unknown as ConstructorParameters<typeof TranscriptionService>[2],
    );

    const result = await service.processMeeting('meeting-1', 'org-1');

    expect(result.id).toBe('transcription-existing');
    expect(result.fullText).toBe('[00:00:01] Me: already saved');
    expect(result.wordCount).toBe(2);
    expect(transcriptStore.clearTranscript).toHaveBeenCalledWith('meeting-1');
    expect(reconcileMeeting).toHaveBeenCalledWith('meeting-1');
  });

  it('persists the Soniox model and dominant detected language from structured chunks', async () => {
    const transcriptionValues = jest.fn().mockReturnValue({
      returning: jest.fn().mockResolvedValue([
        {
          id: 'transcription-1',
          meetingId: 'meeting-1',
          fullText: '[00:00:01] Speaker 1: سلام دنیا',
          language: 'fa',
          confidence: null,
          wordCount: 3,
          durationSeconds: 2,
        },
      ]),
    });
    const segmentValues = jest.fn().mockResolvedValue(undefined);
    let selectCall = 0;
    let insertCall = 0;
    const drizzle = {
      db: {
        select: jest.fn(() => {
          selectCall += 1;
          if (selectCall === 1) {
            return {
              from: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                  limit: jest.fn().mockResolvedValue([
                    {
                      id: 'meeting-1',
                      organizationId: 'org-1',
                      createdBy: null,
                    },
                  ]),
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
      },
    };
    const transcriptStore = {
      getTranscript: jest.fn().mockResolvedValue('[00:00:01] Speaker 1: سلام دنیا hello'),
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
      clearTranscript: jest.fn(),
    };
    const service = new TranscriptionService(
      drizzle as unknown as ConstructorParameters<typeof TranscriptionService>[0],
      transcriptStore as unknown as ConstructorParameters<typeof TranscriptionService>[1],
    );

    await service.processMeeting('meeting-1', 'org-1');

    expect(transcriptionValues).toHaveBeenCalledWith(
      expect.objectContaining({
        modelUsed: 'soniox-stt-rt-v5',
        language: 'fa',
      }),
    );
    expect(segmentValues).toHaveBeenCalledTimes(1);
  });
});
