jest.mock('../briefing', () => ({
  MeetingBriefingService: class MeetingBriefingService {},
  MeetingPrepFactsService: class MeetingPrepFactsService {},
  MeetingPrepReportService: class MeetingPrepReportService {},
}));

jest.mock('../common', () => ({
  CommunicationServiceClient: class CommunicationServiceClient {},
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
  const commsClient = {
    pickDeliveryPlatform: jest.fn().mockResolvedValue('imessage'),
    sendDirectMessageToUser: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const briefingService = { generate: jest.fn() };
  const prepFacts = { build: jest.fn().mockResolvedValue({}) };
  const prepReports = {
    findByCalendarEvent: jest.fn().mockResolvedValue(null),
    save: jest.fn(),
    markDelivered: jest.fn(),
    saveAnswer: jest.fn(),
    claimAnswer: jest.fn(),
  };

  const service = new MeetingPrepService(
    drizzle as never,
    wsService as never,
    participantContext as never,
    commsClient as never,
    briefingService as never,
    prepFacts as never,
    prepReports as never,
  );

  return { service, wsService, commsClient, briefingService, prepFacts, prepReports, drizzle: drizzleChain };
}

describe('MeetingPrepService.deliverBriefing', () => {
  it('sends the stored report instead of regenerating it', async () => {
    const { service, briefingService, commsClient, prepReports } = buildService();
    prepReports.findByCalendarEvent.mockResolvedValue(buildReport());

    await service.deliverBriefing(buildEvent());

    expect(briefingService.generate).not.toHaveBeenCalled();
    expect(commsClient.sendDirectMessageToUser).toHaveBeenCalledWith(
      { organizationId: 'org-1', userId: 'user-1' },
      { userId: 'user-1', text: 'What do you want from this call?', reason: 'meeting_prep' },
      'imessage',
    );
    expect(prepReports.markDelivered).toHaveBeenCalledWith('report-1', 'imessage');
  });

  it('does not record delivery when the DM was not delivered', async () => {
    const { service, commsClient, prepReports } = buildService();
    prepReports.findByCalendarEvent.mockResolvedValue(buildReport());
    commsClient.sendDirectMessageToUser.mockResolvedValue({ delivered: false, reason: 'quiet_hours' });

    await service.deliverBriefing(buildEvent());

    expect(prepReports.markDelivered).not.toHaveBeenCalled();
  });

  it('skips delivery when pre-meeting prep is turned off', async () => {
    const { service, prepReports, drizzle } = buildService();
    drizzle.limit.mockResolvedValueOnce([{ focusDomains: ['task-triage'] }]);

    await service.deliverBriefing(buildEvent());

    expect(prepReports.findByCalendarEvent).not.toHaveBeenCalled();
  });

  it('sends nothing when generation fails', async () => {
    const { service, briefingService, commsClient } = buildService();
    briefingService.generate.mockResolvedValue(null);

    await service.deliverBriefing(buildEvent());

    expect(commsClient.sendDirectMessageToUser).not.toHaveBeenCalled();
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

  it('generates, stores and announces a new report without sending a DM', async () => {
    const { service, briefingService, commsClient, prepFacts, prepReports, wsService } =
      buildService();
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
    expect(commsClient.sendDirectMessageToUser).not.toHaveBeenCalled();
    expect(wsService.emitMeetingPrepReady).toHaveBeenCalledWith('user-1', {
      calendarEventId: 'event-1',
      meetingId: null,
    });
  });
});

describe('MeetingPrepService.claimChatAnswer', () => {
  it('announces a claimed answer to the report owner', async () => {
    const { service, prepReports, wsService } = buildService();
    prepReports.claimAnswer.mockResolvedValue({
      report: buildReport({ answer: 'Agree on pricing' }),
      userId: 'user-1',
      meetingTitle: 'Acme renewal',
    });

    await expect(
      service.claimChatAnswer({
        organizationId: 'org-1',
        userId: 'user-1',
        text: 'Agree on pricing',
        receivedAt: new Date(),
        channel: 'imessage',
      }),
    ).resolves.toEqual({ claimed: true, meetingTitle: 'Acme renewal' });
    expect(wsService.emitMeetingPrepReady).toHaveBeenCalledTimes(1);
  });

  it('reports no claim when there is no open question', async () => {
    const { service, prepReports, wsService } = buildService();
    prepReports.claimAnswer.mockResolvedValue(null);

    await expect(
      service.claimChatAnswer({
        organizationId: 'org-1',
        userId: 'user-1',
        text: 'what is on my calendar?',
        receivedAt: new Date(),
        channel: 'imessage',
      }),
    ).resolves.toEqual({ claimed: false });
    expect(wsService.emitMeetingPrepReady).not.toHaveBeenCalled();
  });
});
