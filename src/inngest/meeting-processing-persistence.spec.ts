jest.mock('drizzle-orm', () => ({
  and: jest.fn(() => 'fenced-condition'),
  eq: jest.fn(() => 'equal-condition'),
}));

jest.mock('../database', () => ({
  DrizzleService: class {},
  meetings: {
    id: 'meeting-id',
    organizationId: 'meeting-organization-id',
    activeProcessingGeneration: 'meeting-generation',
    status: 'meeting-status',
  },
  meetingSummaries: {
    id: 'summary-id',
    transcriptionId: 'summary-transcription-id',
  },
  transcriptions: {
    id: 'transcription-id',
    organizationId: 'transcription-organization-id',
    meetingId: 'transcription-meeting-id',
  },
}));

import { persistMeetingBriefForGeneration } from './meeting-processing-persistence';

function persistenceDrizzle(active: boolean, transcriptionMatches = true) {
  const forUpdate = jest.fn().mockResolvedValue(active ? [{ id: 'meeting-1' }] : []);
  const limit = jest
    .fn()
    .mockReturnValueOnce({ for: forUpdate })
    .mockResolvedValueOnce(transcriptionMatches ? [{ id: 'transcription-1' }] : []);
  const selectWhere = jest.fn(() => ({ limit }));
  const from = jest.fn(() => ({ where: selectWhere }));
  const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
  const values = jest.fn(() => ({ onConflictDoUpdate }));
  const returning = jest.fn().mockResolvedValue([{ id: 'meeting-1' }]);
  const updateWhere = jest.fn(() => ({ returning }));
  const set = jest.fn(() => ({ where: updateWhere }));
  const tx = {
    select: jest.fn(() => ({ from })),
    insert: jest.fn(() => ({ values })),
    update: jest.fn(() => ({ set })),
  };
  return {
    drizzle: {
      db: {
        transaction: jest.fn(async (operation: (value: typeof tx) => Promise<boolean>) =>
          operation(tx),
        ),
      },
    },
    tx,
    onConflictDoUpdate,
  };
}

describe('generation-fenced meeting processing persistence', () => {
  const input = {
    organizationId: 'org-1',
    meetingId: 'meeting-1',
    processingGeneration: 3,
    transcriptionId: 'transcription-1',
    title: 'Current title',
    summary: 'Current summary',
    aiModel: 'model',
    now: new Date('2026-09-09T12:00:00.000Z'),
  };

  it('saves summary and title under one locked active generation', async () => {
    const { drizzle, tx, onConflictDoUpdate } = persistenceDrizzle(true);

    await expect(persistMeetingBriefForGeneration(drizzle as never, input)).resolves.toBe(true);
    expect(tx.select).toHaveBeenCalledTimes(2);
    expect(onConflictDoUpdate).toHaveBeenCalled();
    expect(tx.update).toHaveBeenCalled();
  });

  it('does not touch a reused transcription summary after generation changes', async () => {
    const { drizzle, tx } = persistenceDrizzle(false);

    await expect(persistMeetingBriefForGeneration(drizzle as never, input)).resolves.toBe(false);
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('does not update a transcription outside the fenced meeting', async () => {
    const { drizzle, tx } = persistenceDrizzle(true, false);

    await expect(persistMeetingBriefForGeneration(drizzle as never, input)).resolves.toBe(false);
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });
});
