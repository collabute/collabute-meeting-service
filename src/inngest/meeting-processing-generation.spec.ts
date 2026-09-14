jest.mock('drizzle-orm', () => ({
  and: jest.fn(() => 'fenced-condition'),
  eq: jest.fn(() => 'equal-condition'),
}));

jest.mock('../database', () => ({
  DrizzleService: class {},
  meetings: {
    id: 'meeting-id',
    organizationId: 'organization-id',
    activeProcessingGeneration: 'active-processing-generation',
    status: 'status',
  },
}));

import { eq } from 'drizzle-orm';
import {
  isActiveMeetingProcessingGeneration,
  normalizeProcessingGeneration,
  shouldRetrySupersededMeetingProcessing,
} from './meeting-processing-generation';

function drizzleWithMeeting(meeting: object | null) {
  return {
    db: {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest.fn().mockResolvedValue(meeting ? [meeting] : []),
          })),
        })),
      })),
    },
  };
}

describe('meeting processing generation guard', () => {
  it('restricts legacy events without a generation to generation zero', async () => {
    expect(normalizeProcessingGeneration(undefined)).toBe(0);
    await expect(
      isActiveMeetingProcessingGeneration(drizzleWithMeeting({ id: 'meeting-1' }) as never, {
        meetingId: 'meeting-1',
        organizationId: 'org-1',
      }),
    ).resolves.toBe(true);
  });

  it('rejects invalid and stale processing generations', async () => {
    expect(() => normalizeProcessingGeneration(-1)).toThrow(
      'Meeting processing generation is invalid',
    );
    await expect(
      isActiveMeetingProcessingGeneration(drizzleWithMeeting(null) as never, {
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        processingGeneration: 4,
      }),
    ).resolves.toBe(false);
  });

  it('can fence duplicate runs by expected meeting status', async () => {
    await isActiveMeetingProcessingGeneration(
      drizzleWithMeeting({ id: 'meeting-1' }) as never,
      {
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        processingGeneration: 4,
        expectedStatus: 'PROCESSING',
      },
    );

    expect(eq).toHaveBeenCalledWith('status', 'PROCESSING');
  });

  it('retries a false-supersede when the generation is still active', async () => {
    await expect(
      shouldRetrySupersededMeetingProcessing(drizzleWithMeeting({ id: 'meeting-1' }) as never, {
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        processingGeneration: 1,
      }),
    ).resolves.toBe(true);
  });

  it('accepts a true supersede when the generation has moved on', async () => {
    await expect(
      shouldRetrySupersededMeetingProcessing(drizzleWithMeeting(null) as never, {
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        processingGeneration: 1,
      }),
    ).resolves.toBe(false);
  });
});
