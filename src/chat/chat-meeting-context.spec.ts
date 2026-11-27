jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ChatService } from './chat.service';
import {
  MEETING_CONTEXT_TRANSCRIPT_MAX_CHARS,
  buildMeetingContextPromptSection,
  tailTranscript,
} from './chat-meeting-context';
import { executeMeetingSummaryTool, executeMeetingTranscriptTool } from './chat-read-tools';
import { omitUnrelatedMeetingBrief } from './named-subject';
import type { UserContext } from './chat.types';

const userContext: UserContext = {
  userId: 'user_1',
  userName: 'Sam',
  userEmail: 'sam@example.com',
  organizationId: 'org_1',
  organizationName: 'Org',
};

const LIVE_TRANSCRIPT = [
  'You: Let us start with the Q3 pricing tiers.',
  'Speaker 2: I think we should keep the free tier but cap seats at three.',
].join('\n');

function meetingDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'meeting_1',
    title: 'Pricing sync',
    status: 'IN_PROGRESS',
    actualStart: new Date('2026-11-24T09:30:00.000Z'),
    scheduledStart: new Date('2026-11-24T09:30:00.000Z'),
    actualEnd: null,
    createdAt: new Date('2026-11-24T09:29:00.000Z'),
    participantCount: 2,
    participants: [{ displayName: 'Sam' }, { displayName: 'Alex' }],
    hasTranscription: false,
    brief: null,
    topics: [],
    ...overrides,
  };
}

function createService(options: {
  meeting?: ReturnType<typeof meetingDetail> | Error;
  transcript?: string | null;
}) {
  const service = Object.create(ChatService.prototype) as ChatService & {
    logger: { warn: jest.Mock; error: jest.Mock; debug: jest.Mock; log: jest.Mock };
  };
  const findById =
    options.meeting instanceof Error
      ? jest.fn().mockRejectedValue(options.meeting)
      : jest.fn().mockResolvedValue(options.meeting ?? meetingDetail());
  const getTranscriptForAi = jest
    .fn()
    .mockResolvedValue(options.transcript === undefined ? LIVE_TRANSCRIPT : options.transcript);
  Object.assign(service, {
    logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
    meetingsService: { findById },
    transcriptStore: { getTranscriptForAi },
  });
  return { service, findById, getTranscriptForAi };
}

function loggedText(service: { logger: unknown }): string {
  return Object.values(service.logger as Record<string, jest.Mock>)
    .flatMap((fn) => fn.mock.calls.flat())
    .map(String)
    .join('\n');
}

describe('buildMeetingContextPromptSection', () => {
  it('gives an in-progress meeting chat its transcript so far', async () => {
    const { service, findById } = createService({});

    const section = await buildMeetingContextPromptSection(
      service,
      userContext,
      'meeting_1',
      'trace_1',
    );

    expect(findById).toHaveBeenCalledWith('meeting_1', {
      userId: 'user_1',
      organizationId: 'org_1',
      email: 'sam@example.com',
      role: null,
    });
    expect(section).toContain('## Current Meeting (reference data)');
    expect(section).toContain('"status":"IN_PROGRESS"');
    expect(section).toContain('"title":"Pricing sync"');
    expect(section).toContain('"participants":["Sam","Alex"]');
    expect(section).toContain('"summaryReady":false');
    expect(section).toContain('still going, so it has no summary yet');
    expect(section).toContain('Never say you have no access');
    expect(section).toContain('### Transcript so far');
    expect(section).toContain('keep the free tier but cap seats at three');
  });

  it('keeps only the latest part of a long transcript and points to the full one', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `Speaker 1: line number ${i} of the call`);
    const { service } = createService({ transcript: lines.join('\n') });

    const section = (await buildMeetingContextPromptSection(
      service,
      userContext,
      'meeting_1',
      'trace_1',
    ))!;

    expect(section).toContain('line number 1999 of the call');
    expect(section).not.toContain('line number 0 of the call');
    expect(section).toContain('Only the latest part of the transcript is below');
    expect(section).toContain('getMeetingTranscript with meetingId "meeting_1"');
    expect(section.length).toBeLessThan(MEETING_CONTEXT_TRANSCRIPT_MAX_CHARS + 3000);
  });

  it('says nothing has been transcribed yet instead of claiming no access', async () => {
    const { service } = createService({ transcript: null });

    const section = await buildMeetingContextPromptSection(
      service,
      userContext,
      'meeting_1',
      'trace_1',
    );

    expect(section).toContain('Nothing has been transcribed yet');
    expect(section).not.toContain('<transcript>');
  });

  it('adds the summary of a finished meeting', async () => {
    const { service } = createService({
      meeting: meetingDetail({ status: 'COMPLETED', brief: 'Kept the free tier.' }),
    });

    const section = await buildMeetingContextPromptSection(
      service,
      userContext,
      'meeting_1',
      'trace_1',
    );

    expect(section).toContain('"summaryReady":true');
    expect(section).toContain('### Summary\nKept the free tier.');
    expect(section).toContain('### Transcript\n');
  });

  it.each([
    ['not found', new NotFoundException('Meeting not found')],
    ['forbidden', new ForbiddenException('Cannot access this meeting')],
  ])('adds nothing when the user cannot open the meeting (%s)', async (_label, error) => {
    const { service, getTranscriptForAi } = createService({ meeting: error });

    await expect(
      buildMeetingContextPromptSection(service, userContext, 'meeting_1', 'trace_1'),
    ).resolves.toBeNull();
    expect(getTranscriptForAi).not.toHaveBeenCalled();
  });

  it('never logs transcript content', async () => {
    const { service } = createService({});
    service.transcriptStore.getTranscriptForAi = jest
      .fn()
      .mockRejectedValue(new Error(`redis down while reading ${LIVE_TRANSCRIPT}`));

    await buildMeetingContextPromptSection(service, userContext, 'meeting_1', 'trace_1');

    expect(loggedText(service)).not.toContain('free tier');
  });
});

describe('executeMeetingSummaryTool', () => {
  it('returns the live transcript for a meeting with no summary yet', async () => {
    const { service } = createService({});

    const result = (await executeMeetingSummaryTool(service, userContext, 'meeting_1')) as {
      meeting: Record<string, unknown>;
    };

    expect(result.meeting.brief).toBeNull();
    expect(result.meeting.summaryStatus).toBe('not_ready');
    expect(result.meeting.note).toContain('still in progress, so it has no summary yet');
    expect(result.meeting.note).toContain('Answer from the transcript below');
    expect(result.meeting.liveTranscript).toEqual({
      text: LIVE_TRANSCRIPT,
      truncated: false,
      totalLength: LIVE_TRANSCRIPT.length,
    });
  });

  it('points to getMeetingTranscript when only the latest part fits', async () => {
    const long = Array.from({ length: 1000 }, (_, i) => `Speaker 1: point ${i}`).join('\n');
    const { service } = createService({ transcript: long });

    const result = (await executeMeetingSummaryTool(service, userContext, 'meeting_1')) as {
      meeting: { note: string; liveTranscript: { truncated: boolean; text: string } };
    };

    expect(result.meeting.liveTranscript.truncated).toBe(true);
    expect(result.meeting.liveTranscript.text).toContain('point 999');
    expect(result.meeting.note).toContain('call getMeetingTranscript with meetingId "meeting_1"');
  });

  it('says plainly when nothing has been transcribed yet', async () => {
    const { service } = createService({ transcript: null });

    const result = (await executeMeetingSummaryTool(service, userContext, 'meeting_1')) as {
      meeting: Record<string, unknown>;
    };

    expect(result.meeting.liveTranscript).toBeNull();
    expect(result.meeting.note).toContain('Nothing has been transcribed yet');
  });

  it('leaves a summarised meeting as it was, without reading the transcript', async () => {
    const { service, getTranscriptForAi } = createService({
      meeting: meetingDetail({ status: 'COMPLETED', brief: 'Kept the free tier.' }),
    });

    const result = (await executeMeetingSummaryTool(service, userContext, 'meeting_1')) as {
      meeting: Record<string, unknown>;
    };

    expect(result.meeting.brief).toBe('Kept the free tier.');
    expect(result.meeting).not.toHaveProperty('liveTranscript');
    expect(getTranscriptForAi).not.toHaveBeenCalled();
  });

  it('stays denied when the user cannot open the meeting', async () => {
    const { service, getTranscriptForAi } = createService({
      meeting: new NotFoundException('Meeting not found'),
    });

    const result = await executeMeetingSummaryTool(service, userContext, 'meeting_1');

    expect(result).toEqual({
      type: 'meeting_summary',
      meeting: null,
      error: 'Failed to fetch meeting details',
    });
    expect(getTranscriptForAi).not.toHaveBeenCalled();
  });

  it('drops the transcript of a meeting that is not the one the user named', () => {
    const result = omitUnrelatedMeetingBrief(
      {
        type: 'meeting_summary',
        meeting: {
          id: 'meeting_1',
          title: 'Pricing sync',
          brief: null,
          note: 'Answer from the transcript below.',
          liveTranscript: { text: LIVE_TRANSCRIPT, truncated: false, totalLength: 1 },
        },
      },
      'Prep me for Antler',
    );

    expect(result.matchedSubject).toBe(false);
    expect(result.meeting).not.toHaveProperty('liveTranscript');
    expect(result.meeting).not.toHaveProperty('note');
  });
});

describe('executeMeetingTranscriptTool', () => {
  it('returns what has been said so far in an in-progress meeting', async () => {
    const { service } = createService({});

    const result = await executeMeetingTranscriptTool(service, userContext, 'meeting_1');

    expect(result).toMatchObject({
      type: 'meeting_transcript',
      meeting: { id: 'meeting_1', status: 'IN_PROGRESS' },
      transcript: LIVE_TRANSCRIPT,
      truncated: false,
      live: true,
    });
  });

  it('stays denied when the user cannot open the meeting', async () => {
    const { service, getTranscriptForAi } = createService({
      meeting: new ForbiddenException('Cannot access this meeting'),
    });

    const result = await executeMeetingTranscriptTool(service, userContext, 'meeting_1');

    expect(result).toEqual({
      type: 'meeting_transcript',
      meeting: null,
      error: 'Failed to fetch meeting transcript',
    });
    expect(getTranscriptForAi).not.toHaveBeenCalled();
  });
});

describe('tailTranscript', () => {
  it('cuts at a line start', () => {
    const tail = tailTranscript('aaaa\nbbbb\ncccc', 7);

    expect(tail).toEqual({ text: 'cccc', truncated: true, totalLength: 14 });
  });
});

describe('ChatService.getCachedOrExecute', () => {
  it('does not cache a result the caller marks as live', async () => {
    const service = Object.create(ChatService.prototype) as ChatService;
    const redis = {
      isAvailable: () => true,
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    };
    Object.assign(service, {
      redis,
      logger: { warn: jest.fn(), debug: jest.fn() },
    });

    await service.getCachedOrExecute(
      'key',
      300,
      async () => ({ live: true }),
      (result) => !result.live,
    );
    expect(redis.set).not.toHaveBeenCalled();

    await service.getCachedOrExecute(
      'key',
      300,
      async () => ({ live: false }),
      (result) => !result.live,
    );
    expect(redis.set).toHaveBeenCalledTimes(1);
  });
});
