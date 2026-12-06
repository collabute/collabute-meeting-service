jest.mock('../briefing', () => ({
  MeetingBriefingService: class MeetingBriefingService {},
  MeetingPrepFactsService: class MeetingPrepFactsService {},
  MeetingPrepReportService: class MeetingPrepReportService {},
}));

jest.mock('../common', () => ({
  ParticipantContextClient: class ParticipantContextClient {},
}));

jest.mock('../websocket/websocket.service', () => ({
  WebSocketService: class WebSocketService {},
}));

import { ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import type { CalendarEvent } from '../database';
import type { MeetingPrepReportView } from '../briefing';
import { MeetingPrepService } from './meeting-prep.service';

const HOUR_MS = 60 * 60 * 1000;

function buildReport(overrides: Partial<MeetingPrepReportView> = {}): MeetingPrepReportView {
  return {
    id: 'report-1',
    calendarEventId: 'event-1',
    meetingId: null,
    mode: 'question',
    imessage: 'What do you want from this call?',
    note: '',
    subjects: [],
    answer: null,
    answeredAt: null,
    answerSource: null,
    deliveredAt: null,
    deliveredVia: null,
    sources: null,
    createdAt: new Date(Date.now() - HOUR_MS).toISOString(),
    ...overrides,
  };
}

function buildEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'event-1',
    userId: 'user-1',
    organizationId: 'org-1',
    title: 'Acme renewal',
    startTime: new Date(Date.now() + HOUR_MS),
    endTime: new Date(Date.now() + 2 * HOUR_MS),
    briefingSentAt: null,
    attendeeProfiles: [],
    attendees: [],
    ...overrides,
  } as CalendarEvent;
}

function buildService(event: CalendarEvent | null = buildEvent()) {
  const drizzleChain = {
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn().mockResolvedValue(event ? [event] : []),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
  };
  const drizzle = { db: drizzleChain };
  const wsService = { emitMeetingPrepReady: jest.fn() };
  const participantContext = {
    upsertParticipants: jest.fn(),
    getRelationshipContext: jest.fn().mockResolvedValue(null),
  };
  const briefingService = { generate: jest.fn() };
  const prepFacts = { build: jest.fn().mockResolvedValue({}) };
  const prepReports = {
    findByCalendarEvent: jest.fn().mockResolvedValue(null),
    save: jest.fn(),
    saveAnswer: jest.fn(),
  };

  const service = new MeetingPrepService(
    drizzle as never,
    wsService as never,
    participantContext as never,
    briefingService as never,
    prepFacts as never,
    prepReports as never,
  );

  return { service, wsService, briefingService, prepFacts, prepReports, drizzle: drizzleChain };
}

describe('MeetingPrepService.deliverBriefing', () => {
  it('reuses the stored report instead of regenerating it', async () => {
    const { service, briefingService, prepReports, drizzle } = buildService();
    prepReports.findByCalendarEvent.mockResolvedValue(buildReport());

    await service.deliverBriefing(buildEvent());

    expect(briefingService.generate).not.toHaveBeenCalled();
    expect(drizzle.set).toHaveBeenCalledWith({ briefingSentAt: expect.any(Date) });
  });

  it('skips delivery when pre-meeting prep is turned off', async () => {
    const { service, prepReports, drizzle } = buildService();
    drizzle.limit.mockResolvedValueOnce([{ focusDomains: ['task-triage'] }]);

    await service.deliverBriefing(buildEvent());

    expect(prepReports.findByCalendarEvent).not.toHaveBeenCalled();
  });

  it('leaves the event eligible when generation fails', async () => {
    const { service, briefingService, prepReports, drizzle } = buildService();
    briefingService.generate.mockResolvedValue(null);

    await service.deliverBriefing(buildEvent());

    expect(prepReports.save).not.toHaveBeenCalled();
    expect(drizzle.set).not.toHaveBeenCalled();
  });
});

describe('MeetingPrepService.prepareNow', () => {
  const scope = {
    organizationId: 'org-1',
    userId: 'user-1',
    calendarEventId: 'event-1',
  };

  it('refuses when pre-meeting prep is turned off', async () => {
    const { service, drizzle } = buildService();
    drizzle.limit.mockResolvedValueOnce([{ focusDomains: ['task-triage'] }]);

    await expect(service.prepareNow({ ...scope, regenerate: false })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects an event the user does not own', async () => {
    const { service } = buildService(null);

    await expect(service.prepareNow({ ...scope, regenerate: false })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rejects a meeting that already ended', async () => {
    const { service } = buildService(buildEvent({ endTime: new Date(Date.now() - 1_000) }));

    await expect(service.prepareNow({ ...scope, regenerate: false })).rejects.toThrow(
      'This meeting has already ended.',
    );
  });

  it('returns the existing report without regenerating', async () => {
    const { service, briefingService, prepReports } = buildService();
    const existing = buildReport();
    prepReports.findByCalendarEvent.mockResolvedValue(existing);

    await expect(service.prepareNow({ ...scope, regenerate: false })).resolves.toBe(existing);
    expect(briefingService.generate).not.toHaveBeenCalled();
  });

  it('refuses to regenerate a report made less than a minute ago', async () => {
    const { service, prepReports } = buildService();
    prepReports.findByCalendarEvent.mockResolvedValue(
      buildReport({ createdAt: new Date().toISOString() }),
    );

    await expect(service.prepareNow({ ...scope, regenerate: true })).rejects.toBeInstanceOf(
      HttpException,
    );
  });

  it('gives the model a deadline inside the gateway timeout', async () => {
    const { service, briefingService } = buildService();
    briefingService.generate.mockResolvedValue(null);
    const before = Date.now();

    await expect(service.prepareNow({ ...scope, regenerate: false })).rejects.toBeInstanceOf(
      HttpException,
    );
    const [{ deadline }] = briefingService.generate.mock.calls[0] as [{ deadline: number }];
    expect(deadline).toBeGreaterThan(before);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 25_000);
  });

  it('rejects a second prepare for the same event while the first is running', async () => {
    const { service, briefingService, prepReports } = buildService();
    let finish: (value: null) => void = () => undefined;
    briefingService.generate.mockReturnValue(
      new Promise<null>((resolve) => {
        finish = resolve;
      }),
    );

    const first = service.prepareNow({ ...scope, regenerate: false });
    await new Promise((resolve) => setImmediate(resolve));
    const second = service.prepareNow({ ...scope, regenerate: false });

    await expect(second).rejects.toMatchObject({ status: 409 });
    finish(null);
    await expect(first).rejects.toMatchObject({ status: 503 });
    expect(prepReports.save).not.toHaveBeenCalled();
  });

  it('generates, stores and announces a new report', async () => {
    const { service, briefingService, prepFacts, prepReports, wsService } = buildService();
    const saved = buildReport({ mode: 'report', note: 'Ask about renewal terms.' });
    prepFacts.build.mockResolvedValue({
      you: { recentMeetings: [{ meetingId: 'meet-1', title: 'Kickoff' }] },
      people: [{ sharedMeetings: [{ meetingId: 'meet-1', title: 'Kickoff' }] }],
      openProblems: [{ sourceMeetingId: 'meet-2', sourceMeetingTitle: 'Pricing review' }],
      companies: [{ meetings: [{ meetingId: 'meet-3', title: 'Acme sync' }] }],
    });
    briefingService.generate.mockResolvedValue({
      mode: 'report',
      imessage: 'Short version',
      note: 'Ask about renewal terms.',
      subjects: [],
    });
    prepReports.save.mockResolvedValue(saved);

    await expect(service.prepareNow({ ...scope, regenerate: false })).resolves.toBe(saved);
    expect(prepReports.save).toHaveBeenCalledWith(
      expect.objectContaining({
        sources: [
          { meetingId: 'meet-1', title: 'Kickoff' },
          { meetingId: 'meet-2', title: 'Pricing review' },
          { meetingId: 'meet-3', title: 'Acme sync' },
        ],
      }),
    );
    expect(wsService.emitMeetingPrepReady).toHaveBeenCalledWith('user-1', {
      calendarEventId: 'event-1',
      meetingId: null,
    });
  });
});

describe('MeetingPrepService.hasStoredReport', () => {
  it('treats a failed lookup as no report so the reminder still goes out', async () => {
    const { service, prepReports } = buildService();
    prepReports.findByCalendarEvent.mockRejectedValue(new Error('connection reset'));

    await expect(service.hasStoredReport(buildEvent())).resolves.toBe(false);
  });
});
