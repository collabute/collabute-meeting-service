import { MeetingSearchService } from './meeting-search.service';

const fence = {
  organizationId: 'org-1',
  meetingId: 'meeting-1',
  processingGeneration: 3,
  transcriptionId: 'transcription-1',
};

function createService(state: 'ACTIVE' | 'SUPERSEDED' | 'INPUT_CHANGED') {
  const readRows = [
    [{ id: 'meeting-1', organizationId: 'org-1', title: 'Meeting' }],
    [
      {
        id: 'transcription-1',
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        fullText: 'Transcript',
      },
    ],
    [],
    [],
  ];
  let readIndex = 0;
  const select = jest.fn(() => ({
    from: jest.fn(() => ({
      where: jest.fn(() => {
        const rows = readRows[readIndex++ % readRows.length] ?? [];
        return {
          limit: jest.fn().mockResolvedValue(rows),
          orderBy: jest.fn().mockResolvedValue(rows),
        };
      }),
    })),
  }));
  const lockedRows = [
    [
      {
        id: 'meeting-1',
        title: state === 'INPUT_CHANGED' ? 'Changed meeting' : 'Meeting',
      },
    ],
    [{ id: 'transcription-1', fullText: 'Transcript' }],
    [],
    [],
  ];
  let lockIndex = 0;
  const tx = {
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => {
          const rows =
            state === 'SUPERSEDED' ? [] : lockedRows[lockIndex++ % lockedRows.length] ?? [];
          const locked = { for: jest.fn().mockResolvedValue(rows) };
          return {
            limit: jest.fn(() => locked),
            orderBy: jest.fn(() => locked),
          };
        }),
      })),
    })),
    delete: jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) })),
    insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
  };
  const db = {
    select,
    transaction: jest.fn(async (operation: (value: typeof tx) => Promise<unknown>) => operation(tx)),
  };
  const meetingAi = {
    isAvailable: jest.fn().mockReturnValue(false),
    generateSearchEmbedding: jest.fn(),
  };
  return {
    service: new MeetingSearchService(
      { db } as never,
      meetingAi as never,
      {} as never,
      {} as never,
    ),
    tx,
  };
}

describe('MeetingSearchService generation-fenced rebuild', () => {
  it('does not delete or insert when the generation is superseded', async () => {
    const { service, tx } = createService('SUPERSEDED');

    await expect(service.rebuildMeetingIndex(fence)).resolves.toBe('SUPERSEDED');
    expect(tx.delete).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('replaces chunks only after locking the active meeting and transcription', async () => {
    const { service, tx } = createService('ACTIVE');

    await expect(service.rebuildMeetingIndex(fence)).resolves.toBe('REBUILT');
    expect(tx.select).toHaveBeenCalledTimes(4);
    expect(tx.delete).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledTimes(1);
  });

  it('bounds recomputation and distinguishes changing search inputs', async () => {
    const { service, tx } = createService('INPUT_CHANGED');

    await expect(service.rebuildMeetingIndex(fence)).resolves.toBe('INPUT_CHANGED');
    expect(tx.select).toHaveBeenCalledTimes(8);
    expect(tx.delete).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });
});
