export {};

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

/* oxlint-disable typescript/no-require-imports -- load after dependency mock */
const { TranscriptionService } =
  require('./transcription.service') as typeof import('./transcription.service');
/* oxlint-enable typescript/no-require-imports */

type Chunk = { text: string; speaker: string; startTime: number; endTime: number; source: string };

const fence = { meetingId: 'meeting-1', organizationId: 'org-1', processingGeneration: 1 };

const roomChunks: Chunk[] = [
  {
    text: "Hi, I'm Sarah.",
    speaker: 'them-0',
    startTime: 1794557600,
    endTime: 1794557600,
    source: 'microphone',
  },
  {
    text: "I'm Daniel.",
    speaker: 'them-1',
    startTime: 1794557600,
    endTime: 1794557600,
    source: 'microphone',
  },
  {
    text: 'And I am Marcus.',
    speaker: 'them-2',
    startTime: 1794557600,
    endTime: 1794557600,
    source: 'microphone',
  },
];

function setup(input: {
  chunks?: Chunk[];
  finalNames?: Array<[string, string]>;
  liveNames?: Record<string, string>;
}) {
  const chunks = input.chunks ?? roomChunks;
  const transcription = {
    id: 'transcription-1',
    organizationId: 'org-1',
    meetingId: 'meeting-1',
    confidence: null,
  };
  const segmentValues = jest.fn().mockResolvedValue(undefined);
  const transcriptionValues = jest.fn((values: Record<string, unknown>) => ({
    onConflictDoNothing: jest.fn().mockReturnValue({
      returning: jest.fn().mockResolvedValue([{ ...transcription, ...values }]),
    }),
  }));
  let selectCall = 0;
  let insertCall = 0;
  const locked = (rows: unknown[]) => ({
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue(rows) })),
        orderBy: jest.fn(() => ({ for: jest.fn().mockResolvedValue([]) })),
      }),
    }),
  });
  const db: Record<string, unknown> = {
    select: jest.fn(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 3) {
        return locked([
          {
            id: 'meeting-1',
            organizationId: 'org-1',
            activeProcessingGeneration: 1,
            status: 'PROCESSING',
            createdBy: null,
          },
        ]);
      }
      if (selectCall === 4) return locked([transcription]);
      if (selectCall === 5) return locked([]);
      return { from: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue([]) }) };
    }),
    insert: jest.fn(() => {
      insertCall += 1;
      return { values: insertCall === 1 ? transcriptionValues : segmentValues };
    }),
    transaction: jest.fn(
      async (operation: (tx: unknown) => Promise<unknown>): Promise<unknown> => operation(db),
    ),
  };
  const raw = chunks.map((chunk) => chunk.text).join(' ');
  const transcriptStore = {
    getRedisTranscript: jest.fn().mockResolvedValue(raw),
    getMetadata: jest.fn().mockResolvedValue({ startedAt: 1000, lastUpdatedAt: 3000 }),
    getStructuredChunks: jest.fn().mockResolvedValue(chunks),
    clearTranscript: jest.fn().mockResolvedValue(true),
  };
  const speakerNaming = {
    nameSpeakers: jest.fn().mockResolvedValue(new Map(input.finalNames ?? [])),
  };
  const liveNaming = { getNames: jest.fn().mockResolvedValue(input.liveNames ?? {}) };
  const service = new TranscriptionService(
    { db } as never,
    transcriptStore as never,
    undefined,
    speakerNaming as never,
    undefined,
    liveNaming as never,
  );
  const savedNames = () =>
    (
      segmentValues.mock.calls[0][0] as Array<{
        speakerLabel: string;
        speakerDisplayName: string | null;
      }>
    ).map((segment) => [segment.speakerLabel, segment.speakerDisplayName]);
  return { service, segmentValues, liveNaming, savedNames };
}

describe('TranscriptionService saved segments', () => {
  it('numbers segments in the order they were heard', async () => {
    const { service, segmentValues } = setup({});

    await service.processMeeting('meeting-1', 'org-1', fence);

    const segments = segmentValues.mock.calls[0][0] as Array<{
      text: string;
      sequenceNumber: number;
    }>;
    expect(segments.map((segment) => [segment.sequenceNumber, segment.text])).toEqual([
      [0, "Hi, I'm Sarah."],
      [1, "I'm Daniel."],
      [2, 'And I am Marcus.'],
    ]);
  });

  it('keeps live room names the end-of-meeting pass left unnamed', async () => {
    const { service, savedNames } = setup({
      liveNames: { 'them-1': 'Daniel', 'them-2': 'Marcus' },
    });

    await service.processMeeting('meeting-1', 'org-1', fence);

    expect(savedNames()).toEqual([
      ['them-0', null],
      ['them-1', 'Daniel'],
      ['them-2', 'Marcus'],
    ]);
  });

  it('prefers end-of-meeting names and never gives one name to two voices', async () => {
    const { service, savedNames } = setup({
      finalNames: [['them-2', 'Marcus']],
      liveNames: { 'them-0': 'Marcus', 'them-1': 'Daniel', 'them-2': 'Marx' },
    });

    await service.processMeeting('meeting-1', 'org-1', fence);

    expect(savedNames()).toEqual([
      ['them-0', null],
      ['them-1', 'Daniel'],
      ['them-2', 'Marcus'],
    ]);
  });

  it('ignores live names once the relabel pass renumbered the voices', async () => {
    const { service, savedNames, liveNaming } = setup({ liveNames: { 'them-1': 'Daniel' } });
    jest
      .spyOn(
        service as unknown as { relabelRoomSpeakers: () => Promise<unknown> },
        'relabelRoomSpeakers',
      )
      .mockImplementation(async () =>
        roomChunks.map((chunk, index) => ({ ...chunk, speaker: 'them-' + ((index + 1) % 3) })),
      );

    await service.processMeeting('meeting-1', 'org-1', fence);

    expect(liveNaming.getNames).not.toHaveBeenCalled();
    expect(savedNames().every(([, name]) => name === null)).toBe(true);
  });

  it('saves without live names when Redis fails', async () => {
    const { service, savedNames, liveNaming } = setup({ finalNames: [['them-0', 'Sarah']] });
    liveNaming.getNames.mockRejectedValue(new Error('redis down'));

    await service.processMeeting('meeting-1', 'org-1', fence);

    expect(savedNames()).toEqual([
      ['them-0', 'Sarah'],
      ['them-1', null],
      ['them-2', null],
    ]);
  });
});
