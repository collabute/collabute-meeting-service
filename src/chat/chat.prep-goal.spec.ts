jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { MeetingPrepReportView } from '../briefing';

interface PrepGoalHarness {
  prepReports: { findByMeeting: jest.Mock };
  logger: { warn: jest.Mock };
  buildPrepGoalPromptSection: (
    userContext: { userId: string; organizationId: string },
    meetingId: string,
    traceId: string,
  ) => Promise<string | null>;
}

const userContext = { userId: 'user-1', organizationId: 'org-1' };

function buildReport(overrides: Partial<MeetingPrepReportView> = {}): MeetingPrepReportView {
  return {
    id: 'report-1',
    calendarEventId: 'event-1',
    meetingId: 'meeting-1',
    mode: 'question',
    imessage: 'What do you want from the Acme call?',
    note: '',
    subjects: [],
    answer: 'Agree on the pricing tier',
    answeredAt: '2026-09-27T09:55:00.000Z',
    answerSource: 'imessage',
    deliveredAt: null,
    deliveredVia: null,
    sources: null,
    createdAt: '2026-09-27T09:50:00.000Z',
    ...overrides,
  };
}

function createHarness(report: MeetingPrepReportView | null | Error): PrepGoalHarness {
  const harness = Object.create(ChatService.prototype) as PrepGoalHarness;
  harness.logger = { warn: jest.fn() };
  harness.prepReports = {
    findByMeeting:
      report instanceof Error
        ? jest.fn().mockRejectedValue(report)
        : jest.fn().mockResolvedValue(report),
  };
  return harness;
}

describe('ChatService.buildPrepGoalPromptSection', () => {
  it("adds the owner's answered question as private reference data", async () => {
    const harness = createHarness(buildReport());

    const section = await harness.buildPrepGoalPromptSection(userContext, 'meeting-1', 'trace-1');

    expect(harness.prepReports.findByMeeting).toHaveBeenCalledWith({
      organizationId: 'org-1',
      userId: 'user-1',
      meetingId: 'meeting-1',
    });
    expect(section).toContain('## Your Pre-meeting Goal (private reference data)');
    expect(section).toContain('"answer":"Agree on the pricing tier"');
    expect(section).toContain('Never put it in anything meant for others');
  });

  it('adds nothing without an answer, for report mode, or when there is no report', async () => {
    for (const report of [
      buildReport({ answer: null }),
      buildReport({ answer: '   ' }),
      buildReport({ mode: 'report' }),
      null,
    ]) {
      const harness = createHarness(report);
      await expect(
        harness.buildPrepGoalPromptSection(userContext, 'meeting-1', 'trace-1'),
      ).resolves.toBeNull();
    }
  });

  it('keeps the chat going when the lookup fails', async () => {
    const harness = createHarness(new Error('db down'));

    await expect(
      harness.buildPrepGoalPromptSection(userContext, 'meeting-1', 'trace-1'),
    ).resolves.toBeNull();
    expect(harness.logger.warn).toHaveBeenCalledTimes(1);
  });
});
