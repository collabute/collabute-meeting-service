import { BadRequestException } from '@nestjs/common';

jest.mock('drizzle-orm', () => ({
  and: jest.fn(() => 'and-condition'),
  count: jest.fn(() => 'count-expression'),
  desc: jest.fn(() => 'desc-expression'),
  eq: jest.fn(() => 'eq-condition'),
  ilike: jest.fn(() => 'ilike-condition'),
  inArray: jest.fn(() => 'in-array-condition'),
}));

jest.mock('../database', () => ({
  DrizzleService: class {},
  calendarEvents: {},
  meetingParticipants: { meetingId: 'meeting-participant-meeting-id' },
  meetings: { id: 'meeting-id', status: 'meeting-status' },
  meetingSummaries: {},
  members: {},
  transcriptions: { id: 'transcription-id', meetingId: 'transcription-meeting-id' },
  users: {},
}));

jest.mock('../inngest', () => ({
  InngestService: class {},
}));

jest.mock('../ai', () => ({
  MeetingAiService: class {},
}));

jest.mock('../websocket/websocket.service', () => ({
  WebSocketService: class {},
}));

jest.mock('./services/meeting-access.service', () => ({
  MeetingAccessService: class {},
}));

jest.mock('./services/meeting-search.service', () => ({
  MeetingSearchService: class {},
}));

jest.mock('./services/participant-preview.service', () => ({
  ParticipantPreviewService: class {},
}));

import { MeetingsService } from './meetings.service';

function createMeeting(status: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'meeting-1',
    title: 'Meeting',
    source: 'MANUAL',
    status,
    externalId: null,
    meetingUrl: null,
    scheduledStart: null,
    scheduledEnd: null,
    actualStart: new Date('2026-05-15T09:18:00.000Z'),
    actualEnd: null,
    createdAt: new Date('2026-05-15T09:18:00.000Z'),
    mode: 'STANDARD',
    organizationId: 'org-1',
    createdBy: 'user-1',
    ...overrides,
  };
}

function selectLimit(result: unknown[]) {
  return {
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        limit: jest.fn().mockResolvedValue(result),
      }),
    }),
  };
}

function selectWhere(result: unknown[]) {
  return {
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(result),
    }),
  };
}

function updateReturning(result: unknown[]) {
  return {
    set: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue(result),
      }),
    }),
  };
}

function createService(selectResults: unknown[], updateResult: unknown[] = []) {
  const select = jest.fn();
  for (const result of selectResults) {
    select.mockReturnValueOnce(result);
  }

  const drizzle = {
    db: {
      select,
      update: jest.fn().mockReturnValue(updateReturning(updateResult)),
    },
  };
  const inngest = {
    triggerMeetingProcessing: jest.fn().mockResolvedValue(undefined),
  };

  const service = new MeetingsService(
    drizzle as never,
    inngest as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

  return { service, drizzle, inngest };
}

describe('MeetingsService.endMeeting', () => {
  it('starts processing when an in-progress meeting ends from audio end', async () => {
    const meeting = createMeeting('IN_PROGRESS');
    const updated = createMeeting('PROCESSING', {
      actualEnd: new Date('2026-05-15T09:19:00.000Z'),
    });
    const { service, inngest } = createService(
      [selectLimit([meeting]), selectWhere([{ participantCount: 0 }]), selectLimit([])],
      [updated],
    );

    const result = await service.endMeeting('meeting-1', 'org-1', { source: 'audio_end' });

    expect(result.status).toBe('PROCESSING');
    expect(inngest.triggerMeetingProcessing).toHaveBeenCalledWith({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
    });
  });

  it('returns the current state when the meeting is already ending', async () => {
    const meeting = createMeeting('PROCESSING', {
      actualEnd: new Date('2026-05-15T09:19:00.000Z'),
    });
    const { service, drizzle, inngest } = createService([
      selectLimit([meeting]),
      selectWhere([{ participantCount: 0 }]),
      selectLimit([{ id: 'transcription-1' }]),
    ]);

    const result = await service.endMeeting('meeting-1', 'org-1');

    expect(result.status).toBe('PROCESSING');
    expect(result.hasTranscription).toBe(true);
    expect(drizzle.db.update).not.toHaveBeenCalled();
    expect(inngest.triggerMeetingProcessing).not.toHaveBeenCalled();
  });

  it('does not trigger processing twice when another end request wins the update race', async () => {
    const meeting = createMeeting('IN_PROGRESS');
    const current = createMeeting('PROCESSING', {
      actualEnd: new Date('2026-05-15T09:19:00.000Z'),
    });
    const { service, inngest } = createService(
      [
        selectLimit([meeting]),
        selectLimit([current]),
        selectWhere([{ participantCount: 0 }]),
        selectLimit([]),
      ],
      [],
    );

    const result = await service.endMeeting('meeting-1', 'org-1');

    expect(result.status).toBe('PROCESSING');
    expect(inngest.triggerMeetingProcessing).not.toHaveBeenCalled();
  });

  it('still rejects meetings that have not started', async () => {
    const meeting = createMeeting('SCHEDULED');
    const { service } = createService([selectLimit([meeting])]);

    await expect(service.endMeeting('meeting-1', 'org-1')).rejects.toThrow(BadRequestException);
  });
});
