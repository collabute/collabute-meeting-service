import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

jest.mock('drizzle-orm', () => ({
  and: jest.fn(() => 'and-condition'),
  count: jest.fn(() => 'count-expression'),
  desc: jest.fn(() => 'desc-expression'),
  eq: jest.fn(() => 'eq-condition'),
  ilike: jest.fn(() => 'ilike-condition'),
  inArray: jest.fn(() => 'in-array-condition'),
  isNotNull: jest.fn(() => 'is-not-null-condition'),
  isNull: jest.fn(() => 'is-null-condition'),
  lte: jest.fn(() => 'lte-condition'),
  gt: jest.fn(() => 'gt-condition'),
  sql: jest.fn(() => ({
    mapWith: jest.fn().mockReturnValue('mapped-sql-expression'),
  })),
}));

jest.mock('../database', () => ({
  DrizzleService: class {},
  meetingSourceEnum: { enumValues: ['MANUAL', 'GOOGLE_MEET', 'ZOOM'] },
  meetingStatusEnum: {
    enumValues: [
      'SCHEDULED',
      'IN_PROGRESS',
      'PROCESSING',
      'TRANSCRIPT_READY',
      'COMPLETED',
      'FAILED',
    ],
  },
  calendarEvents: {},
  meetingConversations: { meetingId: 'conversation-meeting-id' },
  meetingDetectedActions: { meetingId: 'detected-action-meeting-id' },
  meetingNotes: { meetingId: 'note-meeting-id' },
  meetingParticipants: { meetingId: 'meeting-participant-meeting-id' },
  meetingSearchChunks: { meetingId: 'search-chunk-meeting-id' },
  meetings: {
    id: 'meeting-id',
    status: 'meeting-status',
    organizationId: 'meeting-organization-id',
    externalId: 'meeting-external-id',
    activeProcessingGeneration: 'meeting-processing-generation',
  },
  meetingProcessingOutbox: {
    organizationId: 'outbox-organization-id',
    meetingId: 'outbox-meeting-id',
    processingGeneration: 'outbox-processing-generation',
  },
  meetingSummaries: { transcriptionId: 'summary-transcription-id' },
  members: {},
  transcriptions: { id: 'transcription-id', meetingId: 'transcription-meeting-id' },
  transcriptionSegments: { transcriptionId: 'segment-transcription-id' },
  users: {},
}));

jest.mock('../database/drizzle.service', () => ({ DrizzleService: class {} }));

jest.mock('../database/schema', () => ({
  meetingSourceEnum: { enumValues: ['MANUAL', 'GOOGLE_MEET', 'ZOOM'] },
  meetingStatusEnum: {
    enumValues: [
      'SCHEDULED',
      'IN_PROGRESS',
      'PROCESSING',
      'TRANSCRIPT_READY',
      'COMPLETED',
      'FAILED',
    ],
  },
  calendarEvents: {},
  meetingConversations: { meetingId: 'conversation-meeting-id' },
  meetingDetectedActions: { meetingId: 'detected-action-meeting-id' },
  meetingNotes: { meetingId: 'note-meeting-id' },
  meetingParticipants: { meetingId: 'meeting-participant-meeting-id' },
  meetingSearchChunks: { meetingId: 'search-chunk-meeting-id' },
  meetings: {
    id: 'meeting-id',
    status: 'meeting-status',
    organizationId: 'meeting-organization-id',
    externalId: 'meeting-external-id',
    activeProcessingGeneration: 'meeting-processing-generation',
  },
  meetingProcessingOutbox: {
    organizationId: 'outbox-organization-id',
    meetingId: 'outbox-meeting-id',
    processingGeneration: 'outbox-processing-generation',
  },
  meetingSummaries: { transcriptionId: 'summary-transcription-id' },
  members: {},
  transcriptions: { id: 'transcription-id', meetingId: 'transcription-meeting-id' },
  transcriptionSegments: { transcriptionId: 'segment-transcription-id' },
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
import { UpdateMeetingSchema } from './meetings.types';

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
    activeProcessingGeneration: 0,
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

function createService(
  selectResults: unknown[],
  updateResult: unknown[] = [],
  insertResult: unknown[] = [],
) {
  const select = jest.fn();
  for (const result of selectResults) {
    select.mockReturnValueOnce(result);
  }

  const db = {
    select,
    insert: jest.fn().mockReturnValue({
      values: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue(insertResult),
        onConflictDoNothing: jest.fn().mockResolvedValue(undefined),
      }),
    }),
    update: jest.fn().mockReturnValue(updateReturning(updateResult)),
    delete: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
    transaction: jest.fn(),
  };
  db.transaction.mockImplementation(async (callback: (tx: typeof db) => Promise<void>) =>
    callback(db),
  );
  const drizzle = { db };
  const inngest = {
    triggerMeetingProcessing: jest.fn().mockResolvedValue(undefined),
    dispatchMeetingProcessing: jest.fn().mockResolvedValue(undefined),
  };
  const audioService = {
    deleteChunks: jest.fn().mockResolvedValue({ deleted: 0 }),
  };

  const ownership = {
    requiresLocalOwnershipForUnmappedDesktopStart: jest.fn().mockResolvedValue(false),
  };
  const service = new MeetingsService(
    drizzle as never,
    inngest as never,
    {} as never,
    {} as never,
    {
      isAdminOrOwner: jest.fn().mockReturnValue(false),
      buildAccessibleMeetingWhere: jest.fn().mockReturnValue('accessible-meetings'),
    } as never,
    {} as never,
    {} as never,
    audioService as never,
    ownership as never,
  );

  return { service, drizzle, inngest, audioService, ownership };
}

describe('MeetingsService dashboard reads', () => {
  it('loads a dashboard meeting page with one database query', async () => {
    const dashboardRows = [
      {
        id: 'meeting-1',
        title: 'Fast meeting',
        status: 'COMPLETED',
        mode: 'STANDARD',
        scheduledStart: null,
        actualStart: new Date('2026-07-23T10:00:00.000Z'),
        actualEnd: new Date('2026-07-23T10:42:00.000Z'),
        participantCount: 3,
        taskCount: 0,
        hasTranscription: true,
        total: 1,
      },
    ];
    const orderBy = jest.fn().mockResolvedValue(dashboardRows);
    const dashboardSelect = {
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          offset: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ orderBy }),
          }),
        }),
      }),
    };
    const { service, drizzle } = createService([dashboardSelect]);

    await expect(
      service.findAllForDashboard(
        {
          userId: 'user-1',
          organizationId: 'org-1',
          email: 'member@example.com',
          role: 'member',
        },
        { page: 1, limit: 50 },
      ),
    ).resolves.toEqual({
      meetings: [
        expect.objectContaining({
          id: 'meeting-1',
          actualEnd: new Date('2026-07-23T10:42:00.000Z'),
          participantCount: 3,
        }),
      ],
      total: 1,
      page: 1,
      limit: 50,
      totalPages: 1,
    });

    expect(drizzle.db.select).toHaveBeenCalledTimes(1);
  });

  it('loads dashboard meeting details with one database query', async () => {
    const dashboardDetail = {
      id: 'meeting-1',
      title: 'Fast meeting',
      status: 'COMPLETED',
      mode: 'STANDARD',
      scheduledStart: null,
      actualStart: new Date('2026-07-23T10:00:00.000Z'),
      actualEnd: new Date('2026-07-23T10:42:00.000Z'),
      participantCount: 2,
      taskCount: 0,
      hasTranscription: true,
      participants: ['Morgan', 'Alex'],
      summaryRecord: {
        brief: 'Decisions and next steps.',
        topics: [{ id: 'topic-1', name: 'Performance', description: 'Page speed' }],
      },
    };
    const dashboardSelect = selectLimit([dashboardDetail]);
    const { service, drizzle } = createService([dashboardSelect]);

    await expect(
      service.findDashboardById('meeting-1', {
        userId: 'user-1',
        organizationId: 'org-1',
        email: 'member@example.com',
        role: 'member',
      }),
    ).resolves.toEqual({
      id: 'meeting-1',
      title: 'Fast meeting',
      status: 'COMPLETED',
      mode: 'STANDARD',
      scheduledStart: null,
      actualStart: new Date('2026-07-23T10:00:00.000Z'),
      actualEnd: new Date('2026-07-23T10:42:00.000Z'),
      participantCount: 2,
      taskCount: 0,
      hasTranscription: true,
      participants: ['Morgan', 'Alex'],
      brief: 'Decisions and next steps.',
      topics: [{ id: 'topic-1', name: 'Performance', description: 'Page speed' }],
    });

    expect(drizzle.db.select).toHaveBeenCalledTimes(1);
  });
});

describe('MeetingsService.create calendar idempotency', () => {
  const user = {
    id: 'user-1',
    organizationId: 'org-1',
    role: 'member',
    permissions: [],
  };
  const input = {
    title: 'Calendar meeting',
    source: 'GOOGLE_MEET' as const,
    externalId: 'calendar-event-1',
  };

  it('returns the canonical meeting when the calendar event already has one', async () => {
    const existing = createMeeting('SCHEDULED', { externalId: input.externalId });
    const { service, drizzle } = createService([selectLimit([existing])]);

    await expect(service.create(user, input)).resolves.toMatchObject({
      id: 'meeting-1',
      externalId: input.externalId,
    });
    expect(drizzle.db.insert).not.toHaveBeenCalled();
  });

  it('recovers the canonical meeting when another request wins the insert race', async () => {
    const existing = createMeeting('SCHEDULED', { externalId: input.externalId });
    const select = jest
      .fn()
      .mockReturnValueOnce(selectLimit([]))
      .mockReturnValueOnce(selectLimit([existing]));
    const insert = jest.fn().mockReturnValue({
      values: jest.fn().mockReturnValue({
        returning: jest.fn().mockRejectedValue(
          Object.assign(new Error('duplicate key'), {
            cause: {
              code: '23505',
              constraint: 'meetings_organization_external_id_unique',
            },
          }),
        ),
      }),
    });
    const service = new MeetingsService(
      { db: { select, insert } } as never,
      {} as never,
      {} as never,
      {} as never,
      { isAdminOrOwner: jest.fn().mockReturnValue(false) } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        requiresLocalOwnershipForUnmappedDesktopStart: jest.fn().mockResolvedValue(false),
      } as never,
    );

    await expect(service.create(user, input)).resolves.toMatchObject({
      id: 'meeting-1',
      externalId: input.externalId,
    });
    expect(insert).toHaveBeenCalledTimes(1);
  });
});

describe('MeetingsService quick-start calendar participants', () => {
  it('keeps every calendar attendee while two-person speaker attribution stays disabled', () => {
    const { service } = createService([]);
    const prepareQuickStartParticipants = (
      service as unknown as {
        prepareQuickStartParticipants: (
          user: { email: string; name: string },
          input: {
            calendarAttendees: string[];
            calendarAttendeeDetails: Array<{
              email: string;
              displayName: string;
              isSelf: boolean;
            }>;
            twoAttendeeSpeakerAttribution: boolean;
          },
        ) => Array<{ email: string | null }>;
      }
    ).prepareQuickStartParticipants.bind(service);

    const participants = prepareQuickStartParticipants(
      { email: 'behrooz@collabute.com', name: 'Behrooz' },
      {
        calendarAttendees: [
          'behrooz@collabute.com',
          'alice@example.com',
          'bob@example.com',
          'carol@example.com',
        ],
        calendarAttendeeDetails: [
          { email: 'behrooz@collabute.com', displayName: 'Behrooz', isSelf: true },
          { email: 'alice@example.com', displayName: 'Alice', isSelf: false },
          { email: 'bob@example.com', displayName: 'Bob', isSelf: false },
          { email: 'carol@example.com', displayName: 'Carol', isSelf: false },
        ],
        twoAttendeeSpeakerAttribution: false,
      },
    );

    expect(participants.map((participant) => participant.email)).toEqual([
      'behrooz@collabute.com',
      'alice@example.com',
      'bob@example.com',
      'carol@example.com',
    ]);
  });
});

describe('MeetingsService.endMeeting', () => {
  it('starts processing when an in-progress meeting ends from audio end', async () => {
    const meeting = createMeeting('IN_PROGRESS');
    const updated = createMeeting('PROCESSING', {
      actualEnd: new Date('2026-05-15T09:19:00.000Z'),
      activeProcessingGeneration: 1,
    });
    const { service, drizzle, inngest } = createService(
      [selectLimit([meeting]), selectWhere([{ participantCount: 0 }]), selectLimit([])],
      [updated],
    );

    const result = await service.endMeeting('meeting-1', 'org-1', { source: 'audio_end' });

    expect(result.status).toBe('PROCESSING');
    expect(inngest.dispatchMeetingProcessing).toHaveBeenCalledWith({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 1,
    });
    expect(drizzle.db.insert).toHaveBeenCalled();
  });

  it('does not redispatch when the meeting is already processing', async () => {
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
    expect(inngest.dispatchMeetingProcessing).not.toHaveBeenCalled();
  });

  it('does not redispatch when another end request wins the transition race', async () => {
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
    expect(inngest.dispatchMeetingProcessing).not.toHaveBeenCalled();
  });

  it('still rejects meetings that have not started', async () => {
    const meeting = createMeeting('SCHEDULED');
    const { service } = createService([selectLimit([meeting])]);

    await expect(service.endMeeting('meeting-1', 'org-1')).rejects.toThrow(BadRequestException);
  });

  it('rejects the generic end lifecycle for an ownership-backed meeting', async () => {
    const meeting = createMeeting('IN_PROGRESS', { captureOccurrenceId: 'occurrence-1' });
    const { service, drizzle } = createService([selectLimit([meeting])]);

    await expect(service.endMeeting('meeting-1', 'org-1')).rejects.toThrow(ConflictException);
    expect(drizzle.db.update).not.toHaveBeenCalled();
  });
});

describe('MeetingsService.recoverStuckProcessing', () => {
  it('requeues a stuck processing meeting on a new generation', async () => {
    const stuck = createMeeting('PROCESSING', {
      actualEnd: new Date('2026-05-15T09:00:00.000Z'),
      activeProcessingGeneration: 1,
    });
    const recovered = createMeeting('PROCESSING', {
      actualEnd: stuck.actualEnd,
      activeProcessingGeneration: 2,
    });
    const { service, drizzle, inngest } = createService([selectLimit([stuck])], [recovered]);

    await expect(
      service.recoverStuckProcessing(new Date('2026-05-15T09:01:00.000Z')),
    ).resolves.toEqual({ recovered: 1 });
    expect(inngest.dispatchMeetingProcessing).toHaveBeenCalledWith({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 2,
    });
    expect(drizzle.db.insert).toHaveBeenCalled();
  });

  it('does nothing when no processing meeting is stale', async () => {
    const { service, inngest } = createService([selectLimit([])]);

    await expect(
      service.recoverStuckProcessing(new Date('2026-05-15T09:19:05.000Z')),
    ).resolves.toEqual({ recovered: 0 });
    expect(inngest.dispatchMeetingProcessing).not.toHaveBeenCalled();
  });
});

describe('MeetingsService.delete', () => {
  it('purges durable raw audio before deleting the meeting row', async () => {
    const meeting = createMeeting('COMPLETED');
    const { service, drizzle, audioService } = createService([
      selectLimit([meeting]),
      selectWhere([]),
    ]);

    await service.delete('meeting-1', 'org-1');

    expect(audioService.deleteChunks).toHaveBeenCalledWith('meeting-1', 'org-1');
    expect(audioService.deleteChunks.mock.invocationCallOrder[0]).toBeLessThan(
      drizzle.db.delete.mock.invocationCallOrder[0],
    );
  });

  it('rejects generic deletion for an ownership-backed meeting', async () => {
    const meeting = createMeeting('COMPLETED', { captureOccurrenceId: 'occurrence-1' });
    const { service, audioService, drizzle } = createService([selectLimit([meeting])]);

    await expect(service.delete('meeting-1', 'org-1')).rejects.toThrow(ConflictException);
    expect(audioService.deleteChunks).not.toHaveBeenCalled();
    expect(drizzle.db.delete).not.toHaveBeenCalled();
  });

  it('removes transcript and note dependencies atomically before the meeting row', async () => {
    const meeting = createMeeting('COMPLETED');
    const { service, audioService, drizzle } = createService([
      selectLimit([meeting]),
      selectWhere([{ id: 'transcription-1' }]),
    ]);

    await service.delete('meeting-1', 'org-1');

    expect(audioService.deleteChunks).toHaveBeenCalledWith('meeting-1', 'org-1');
    expect(drizzle.db.transaction).toHaveBeenCalledTimes(1);
    expect(drizzle.db.delete).toHaveBeenCalledTimes(9);
    const deletedTables = drizzle.db.delete.mock.calls.map(([table]) => table);
    expect(deletedTables.at(-1)).toBe(require('../database/schema').meetings);
  });
});

describe('MeetingsService.update', () => {
  it('removes lifecycle status from generic update input', () => {
    expect(UpdateMeetingSchema.parse({ status: 'PROCESSING' })).toEqual({});
  });
});

describe('MeetingsService.quickStart ownership', () => {
  const ownershipInput = {
    source: 'MANUAL' as const,
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    ownership: {
      expectedGeneration: 0,
      leaseToken: 'l'.repeat(32),
      scheduledAnchor: new Date('2026-07-11T10:00:00.000Z'),
    },
  };

  it('fails closed instead of downgrading a claimed local capture without desktop provenance', async () => {
    const { service } = createService([]);

    await expect(
      service.quickStart(
        {
          id: 'user-1',
          organizationId: 'org-1',
          role: 'member',
          permissions: [],
        },
        ownershipInput,
      ),
    ).rejects.toThrow('trusted DESKTOP provenance');
  });

  it('fails closed for an enforced trusted desktop quick-start without a normalized occurrence', async () => {
    const { service, ownership } = createService([]);
    ownership.requiresLocalOwnershipForUnmappedDesktopStart.mockResolvedValue(true);
    const user = {
      id: 'user-1',
      organizationId: 'org-1',
      role: 'member',
      permissions: [],
      captureProvenance: {
        trusted: true as const,
        organizationId: 'org-1',
        userId: 'user-1',
        surface: 'DESKTOP' as const,
        clientSessionId: 'capture-session-1',
        installationIdSha256: 'a'.repeat(64),
        membershipId: 'member-1',
        provenanceVersion: 1,
        provenanceExpiresAt: new Date('2026-07-11T11:00:00.000Z'),
        requestId: 'request-1',
      },
    };

    await expect(service.quickStart(user, { source: 'MANUAL' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('creates the meeting only through the ownership transaction and emits after it commits', async () => {
    const meeting = createMeeting('IN_PROGRESS', {
      meetingUrl: ownershipInput.meetingUrl,
      captureOccurrenceId: 'occurrence-1',
    });
    const transaction = {
      insert: jest
        .fn()
        .mockReturnValueOnce({
          values: jest.fn().mockReturnValue({
            returning: jest.fn().mockResolvedValue([meeting]),
          }),
        })
        .mockReturnValueOnce({ values: jest.fn().mockResolvedValue(undefined) }),
    };
    const drizzle = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            innerJoin: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([]),
            }),
          }),
        }),
        insert: jest.fn(),
      },
    };
    const ownership = {
      claimAndActivateLocal: jest.fn(async (input) => {
        const created = await input.createLocalMeeting(transaction, 'occurrence-1');
        return {
          ownershipId: 'ownership-1',
          generation: 1,
          leaseExpiresAt: new Date('2026-07-11T10:00:45.000Z'),
          value: created.value,
        };
      }),
    };
    const wsService = { emitMeetingStarted: jest.fn() };
    const service = new MeetingsService(
      drizzle as never,
      { triggerMeetingProcessing: jest.fn() } as never,
      {} as never,
      wsService as never,
      { isAdminOrOwner: jest.fn().mockReturnValue(false) } as never,
      {} as never,
      {} as never,
      { deleteChunks: jest.fn() } as never,
      ownership as never,
    );
    const user = {
      id: 'user-1',
      organizationId: 'org-1',
      email: 'user@example.com',
      name: 'User One',
      role: 'member',
      permissions: [],
      captureProvenance: {
        trusted: true as const,
        organizationId: 'org-1',
        userId: 'user-1',
        surface: 'DESKTOP' as const,
        clientSessionId: 'capture-session-1',
        installationIdSha256: 'a'.repeat(64),
        membershipId: 'member-1',
        provenanceVersion: 1,
        provenanceExpiresAt: new Date('2026-07-11T11:00:00.000Z'),
        requestId: 'request-1',
      },
    };

    const result = await service.quickStart(user, ownershipInput, 'idem-quick-start');

    expect(drizzle.db.insert).not.toHaveBeenCalled();
    expect(ownership.claimAndActivateLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedGeneration: 0,
        leaseToken: ownershipInput.ownership.leaseToken,
        cohortKey: 'idem-quick-start',
      }),
    );
    expect(transaction.insert).toHaveBeenCalledTimes(2);
    expect(wsService.emitMeetingStarted).toHaveBeenCalledWith(
      'meeting-1',
      expect.objectContaining({ meetingId: 'meeting-1' }),
    );
    expect(result.ownership).toMatchObject({ ownershipId: 'ownership-1', generation: 1 });
  });
});
