jest.mock('../../database', () => {
  let id = 0;
  return {
    DrizzleService: class DrizzleService {},
    createId: jest.fn(() => `command-${++id}`),
    calendarEvents: {
      id: 'calendar_event_id',
      userId: 'calendar_user_id',
      organizationId: 'calendar_organization_id',
      provider: 'calendar_provider',
      externalEventId: 'calendar_external_event_id',
      materialChangeVersion: 'calendar_material_change_version',
    },
    meetingCaptureCommands: {
      organizationId: 'command_organization_id',
      idempotencyKey: 'command_idempotency_key',
    },
  };
});

import { calendarEvents, meetingCaptureCommands } from '../../database';
import type { MeetingCaptureCommand } from '../../database/schema/meeting-capture';
import { CalendarCaptureOutboxRepository } from './calendar-capture-outbox.repository';

type CalendarEvent = typeof calendarEvents.$inferSelect;

class FakeQuery<T> implements PromiseLike<T[]> {
  constructor(private readonly rows: () => T[]) {}

  where(): this {
    return this;
  }

  limit(): this {
    return this;
  }

  orderBy(): this {
    return this;
  }

  for(): Promise<T[]> {
    return Promise.resolve(this.rows());
  }

  then<TResult1 = T[], TResult2 = never>(
    onfulfilled?: ((value: T[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.rows()).then(onfulfilled, onrejected);
  }
}

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'event-1',
    organizationId: 'org-1',
    userId: 'user-1',
    provider: 'google',
    externalEventId: 'external-1',
    externalCalendarId: 'primary',
    title: 'Meeting',
    description: null,
    startTime: new Date('2026-07-11T10:00:00.000Z'),
    endTime: new Date('2026-07-11T11:00:00.000Z'),
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    sourceUrl: null,
    meetingPlatform: 'GOOGLE_MEET',
    organizerEmail: null,
    organizerDisplayName: null,
    organizerIsSelf: true,
    selfAttendeeEmail: null,
    selfResponseStatus: 'accepted',
    eventStatus: 'confirmed',
    recurringEventId: null,
    recurrenceRule: null,
    originalStartTime: null,
    materialFingerprint: null,
    materialChangeVersion: 1,
    materialChangedAt: null,
    providerUpdatedAt: null,
    attendees: [],
    attendeeProfiles: [],
    location: null,
    reminder10minSentAt: null,
    reminder1minSentAt: null,
    briefingSentAt: null,
    isDismissed: false,
    syncToken: null,
    lastSyncedAt: new Date('2026-07-11T09:00:00.000Z'),
    createdAt: new Date('2026-07-11T09:00:00.000Z'),
    updatedAt: new Date('2026-07-11T09:00:00.000Z'),
    ...overrides,
  };
}

function fakeDatabase(
  initialEvents: CalendarEvent[],
  initialCommands: MeetingCaptureCommand[] = [],
  options: { includeDeadLettered?: boolean } = {},
) {
  const events = initialEvents;
  const commands = initialCommands;
  const operations: string[] = [];
  let transactionCount = 0;
  let updateCount = 0;
  let insertCount = 0;
  let tail = Promise.resolve();

  const tx = {
    select: jest.fn(() => ({
      from: (table: unknown) =>
        new FakeQuery(
          () =>
            (table === calendarEvents
              ? events
              : commands.filter(
                  (command) =>
                    (options.includeDeadLettered || command.status !== 'DEAD_LETTERED') &&
                    !(
                      command.status === 'PROCESSING' &&
                      command.attemptCount >= command.maxAttempts &&
                      command.leaseExpiresAt &&
                      command.leaseExpiresAt > new Date('2026-07-11T09:30:00.000Z')
                    ),
                )) as never[],
        ),
    })),
    update: jest.fn((table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          operations.push('update');
          updateCount += 1;
          if (table === calendarEvents && events.length > 0) {
            const current = events[0];
            Object.assign(current, values, {
              materialChangeVersion: current.materialChangeVersion + 1,
            });
            return { rowCount: 1 };
          }
          if (table === meetingCaptureCommands && commands.length > 0) {
            if (
              values.status === 'DEAD_LETTERED' &&
              commands[0].attemptCount < commands[0].maxAttempts
            ) {
              return { rowCount: 0 };
            }
            if (
              values.status === 'DEAD_LETTERED' &&
              commands[0].status === 'PROCESSING' &&
              commands[0].leaseExpiresAt &&
              values.processedAt instanceof Date &&
              commands[0].leaseExpiresAt > values.processedAt
            ) {
              return { rowCount: 0 };
            }
            Object.assign(commands[0], values);
            return { rowCount: 1 };
          }
          return { rowCount: 0 };
        },
      }),
    })),
    insert: jest.fn((table: unknown) => ({
      values: async (values: MeetingCaptureCommand) => {
        operations.push('insert');
        insertCount += 1;
        if (table === meetingCaptureCommands) commands.push(values);
      },
    })),
  };

  const db = {
    transaction: jest.fn(<T>(callback: (transaction: typeof tx) => Promise<T>): Promise<T> => {
      transactionCount += 1;
      const run = tail.then(() => callback(tx));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }),
  };

  return {
    db,
    tx,
    events,
    commands,
    operations,
    counts: () => ({ transactionCount, updateCount, insertCount }),
  };
}

describe('CalendarCaptureOutboxRepository', () => {
  const now = new Date('2026-07-11T09:30:00.000Z');

  it('reserves a non-sensitive SYSTEM PLAN in the caller transaction and replays it', async () => {
    const fake = fakeDatabase([event({ materialChangeVersion: 3 })]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);
    const calendarEvent = {
      id: 'event-1',
      organizationId: 'org-1',
      materialChangeVersion: 3,
    };

    const first = await repository.reserveCalendarPlan(fake.tx as never, calendarEvent, now);
    const replay = await repository.reserveCalendarPlan(fake.tx as never, calendarEvent, now);

    expect(replay).toEqual(first);
    expect(fake.counts().transactionCount).toBe(0);
    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]).toEqual(
      expect.objectContaining({
        organizationId: 'org-1',
        calendarEventId: 'event-1',
        actorKind: 'SYSTEM',
        actorMembershipIdSnapshot: null,
        actorUserIdSnapshot: null,
        type: 'PLAN',
        targetKind: 'CALENDAR',
        requestPayload: { materialChangeVersion: 3 },
      }),
    );
    expect(JSON.stringify(fake.commands[0])).not.toContain('meetingUrl');
  });

  it('requeues a dead-lettered calendar PLAN so the worker can mint bot execution again', async () => {
    const fake = fakeDatabase([event({ materialChangeVersion: 3 })], [], {
      includeDeadLettered: true,
    });
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);
    const calendarEvent = {
      id: 'event-1',
      organizationId: 'org-1',
      materialChangeVersion: 3,
    };

    const first = await repository.reserveCalendarPlan(fake.tx as never, calendarEvent, now);
    Object.assign(fake.commands[0], {
      status: 'DEAD_LETTERED',
      attemptCount: 10,
      lastErrorCode: 'LEASE_EXHAUSTED',
      processedAt: now,
      nextRunAt: null,
      leaseExpiresAt: null,
    });
    const replay = await repository.reserveCalendarPlan(fake.tx as never, calendarEvent, now);

    expect(replay).toEqual(first);
    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]).toEqual(
      expect.objectContaining({
        status: 'PENDING',
        attemptCount: 0,
        lastErrorCode: null,
        processedAt: null,
        nextRunAt: now,
        leaseExpiresAt: null,
      }),
    );
  });

  it('writes the soft tombstone and non-sensitive system cancellation in one transaction', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    const result = await repository.cancelProviderEvent({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google',
      externalEventId: 'external-1',
      reason: 'PROVIDER_CANCELLED',
      now,
    });

    expect(result).toEqual({
      calendarEventId: 'event-1',
      commandId: expect.any(String),
      materialChangeVersion: 2,
      tombstoned: true,
    });
    expect(fake.operations).toEqual(['update', 'insert']);
    expect(fake.counts()).toEqual({ transactionCount: 1, updateCount: 1, insertCount: 1 });
    expect(fake.events[0]).toEqual(
      expect.objectContaining({
        eventStatus: 'cancelled',
        isDismissed: true,
        materialChangedAt: now,
        materialChangeVersion: 2,
      }),
    );
    expect(fake.commands[0]).toEqual(
      expect.objectContaining({
        organizationId: 'org-1',
        calendarEventId: 'event-1',
        actorKind: 'SYSTEM',
        actorMembershipIdSnapshot: null,
        actorUserIdSnapshot: null,
        type: 'CANCEL',
        targetKind: 'CALENDAR',
        requestPayload: { materialChangeVersion: 2, reasonCode: 'SCHEDULE_CHANGED' },
      }),
    );
    expect(JSON.stringify(fake.commands[0])).not.toContain('meetingUrl');
  });

  it('replays duplicate provider cancellation without another version bump or command', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);
    const input = {
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google' as const,
      externalEventId: 'external-1',
      reason: 'PROVIDER_CANCELLED' as const,
      now,
    };

    const first = await repository.cancelProviderEvent(input);
    const replay = await repository.cancelProviderEvent(input);

    expect(replay).toEqual({ ...first, tombstoned: false });
    expect(fake.events[0].materialChangeVersion).toBe(2);
    expect(fake.counts()).toEqual({ transactionCount: 2, updateCount: 1, insertCount: 1 });
  });

  it('serializes concurrent duplicate cancellation into one tombstone and one command', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);
    const input = {
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google' as const,
      externalEventId: 'external-1',
      reason: 'PROVIDER_CANCELLED' as const,
      now,
    };

    const [first, second] = await Promise.all([
      repository.cancelProviderEvent(input),
      repository.cancelProviderEvent(input),
    ]);

    expect(first?.commandId).toBe(second?.commandId);
    expect(fake.counts()).toEqual({ transactionCount: 2, updateCount: 1, insertCount: 1 });
  });

  it('replays the existing cancellation when a provider delete races an integration disconnect', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    const providerResult = await repository.cancelProviderEvent({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google',
      externalEventId: 'external-1',
      reason: 'PROVIDER_CANCELLED',
      now,
    });
    const [disconnectResult] = await repository.cancelProviderEvents({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google',
      reason: 'INTEGRATION_DISCONNECTED',
      now,
    });

    expect(disconnectResult.commandId).toBe(providerResult?.commandId);
    expect(disconnectResult.tombstoned).toBe(false);
    expect(fake.counts()).toEqual({ transactionCount: 2, updateCount: 1, insertCount: 1 });
  });

  it('fails closed before opening a transaction when tenant identity is missing', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    await expect(
      repository.cancelProviderEvents({
        userId: 'user-1',
        organizationId: ' ',
        provider: 'outlook',
        reason: 'INTEGRATION_DISCONNECTED',
      }),
    ).rejects.toThrow('Calendar cancellation requires user and organization identity');
    expect(fake.counts().transactionCount).toBe(0);
  });

  it('reclaims an expired processing lease for crash-safe replay', async () => {
    const expired = {
      id: 'command-expired',
      organizationId: 'org-1',
      sessionId: null,
      occurrenceId: null,
      expectedOwnershipGeneration: null,
      botAuthorityId: null,
      botExecutionKind: null,
      calendarEventId: 'event-1',
      actorKind: 'SYSTEM',
      actorMembershipIdSnapshot: null,
      actorUserIdSnapshot: null,
      type: 'CANCEL',
      targetKind: 'CALENDAR',
      status: 'PROCESSING',
      idempotencyKey: 'calendar-cancel:expired',
      requestFingerprint: 'a'.repeat(64),
      payloadVersion: 1,
      requestPayload: { materialChangeVersion: 2, reasonCode: 'SCHEDULE_CHANGED' },
      attemptCount: 1,
      maxAttempts: 10,
      leaseGeneration: 1,
      leaseExpiresAt: new Date('2026-07-11T09:29:00.000Z'),
      lastErrorCode: null,
      nextRunAt: null,
      processedAt: null,
      createdAt: new Date('2026-07-11T09:00:00.000Z'),
      updatedAt: new Date('2026-07-11T09:00:00.000Z'),
    } satisfies MeetingCaptureCommand;
    const fake = fakeDatabase([], [expired]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    await expect(repository.claimNextCancellation(now, 30_000)).resolves.toEqual({
      commandId: 'command-expired',
      organizationId: 'org-1',
      calendarEventId: 'event-1',
      materialChangeVersion: 2,
      leaseGeneration: 2,
    });
    expect(fake.commands[0]).toEqual(
      expect.objectContaining({
        status: 'PROCESSING',
        attemptCount: 2,
        leaseGeneration: 2,
        leaseExpiresAt: new Date('2026-07-11T09:30:30.000Z'),
      }),
    );
  });

  it('dead-letters an exhausted cancellation before it can poison the claimant', async () => {
    const exhausted = {
      id: 'command-exhausted',
      organizationId: 'org-1',
      sessionId: null,
      occurrenceId: null,
      expectedOwnershipGeneration: null,
      botAuthorityId: null,
      botExecutionKind: null,
      calendarEventId: 'event-1',
      actorKind: 'SYSTEM',
      actorMembershipIdSnapshot: null,
      actorUserIdSnapshot: null,
      type: 'CANCEL',
      targetKind: 'CALENDAR',
      status: 'RETRY_PENDING',
      idempotencyKey: 'calendar-cancel:exhausted',
      requestFingerprint: 'b'.repeat(64),
      payloadVersion: 1,
      requestPayload: { materialChangeVersion: 2, reasonCode: 'SCHEDULE_CHANGED' },
      attemptCount: 3,
      maxAttempts: 3,
      leaseGeneration: 3,
      leaseExpiresAt: null,
      lastErrorCode: 'INTERNAL_RETRYABLE',
      nextRunAt: new Date('2026-07-11T09:29:00.000Z'),
      processedAt: null,
      createdAt: new Date('2026-07-11T09:00:00.000Z'),
      updatedAt: new Date('2026-07-11T09:00:00.000Z'),
    } satisfies MeetingCaptureCommand;
    const fake = fakeDatabase([], [exhausted]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    await expect(repository.claimNextCancellation(now, 30_000)).resolves.toBeNull();
    expect(fake.commands[0]).toEqual(
      expect.objectContaining({
        status: 'DEAD_LETTERED',
        lastErrorCode: 'LEASE_EXHAUSTED',
        processedAt: now,
        nextRunAt: null,
      }),
    );
  });

  it('preserves an unexpired final-attempt processing lease', async () => {
    const active = {
      id: 'command-active-final-attempt',
      organizationId: 'org-1',
      sessionId: null,
      occurrenceId: null,
      expectedOwnershipGeneration: null,
      botAuthorityId: null,
      botExecutionKind: null,
      calendarEventId: 'event-1',
      actorKind: 'SYSTEM',
      actorMembershipIdSnapshot: null,
      actorUserIdSnapshot: null,
      type: 'CANCEL',
      targetKind: 'CALENDAR',
      status: 'PROCESSING',
      idempotencyKey: 'calendar-cancel:active-final',
      requestFingerprint: 'c'.repeat(64),
      payloadVersion: 1,
      requestPayload: { materialChangeVersion: 2, reasonCode: 'SCHEDULE_CHANGED' },
      attemptCount: 3,
      maxAttempts: 3,
      leaseGeneration: 3,
      leaseExpiresAt: new Date('2026-07-11T09:31:00.000Z'),
      lastErrorCode: null,
      nextRunAt: null,
      processedAt: null,
      createdAt: new Date('2026-07-11T09:00:00.000Z'),
      updatedAt: new Date('2026-07-11T09:00:00.000Z'),
    } satisfies MeetingCaptureCommand;
    const fake = fakeDatabase([], [active]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    await expect(repository.claimNextCancellation(now, 30_000)).resolves.toBeNull();
    expect(fake.commands[0]).toEqual(
      expect.objectContaining({
        status: 'PROCESSING',
        attemptCount: 3,
        leaseExpiresAt: new Date('2026-07-11T09:31:00.000Z'),
        processedAt: null,
      }),
    );
  });

  it('reclaims an under-limit processing lease at its exact expiry boundary', async () => {
    const exactExpiry = {
      id: 'command-exact-expiry',
      organizationId: 'org-1',
      sessionId: null,
      occurrenceId: null,
      expectedOwnershipGeneration: null,
      botAuthorityId: null,
      botExecutionKind: null,
      calendarEventId: 'event-1',
      actorKind: 'SYSTEM',
      actorMembershipIdSnapshot: null,
      actorUserIdSnapshot: null,
      type: 'CANCEL',
      targetKind: 'CALENDAR',
      status: 'PROCESSING',
      idempotencyKey: 'calendar-cancel:exact-expiry',
      requestFingerprint: 'd'.repeat(64),
      payloadVersion: 1,
      requestPayload: { materialChangeVersion: 2, reasonCode: 'SCHEDULE_CHANGED' },
      attemptCount: 1,
      maxAttempts: 3,
      leaseGeneration: 1,
      leaseExpiresAt: now,
      lastErrorCode: null,
      nextRunAt: null,
      processedAt: null,
      createdAt: new Date('2026-07-11T09:00:00.000Z'),
      updatedAt: new Date('2026-07-11T09:00:00.000Z'),
    } satisfies MeetingCaptureCommand;
    const fake = fakeDatabase([], [exactExpiry]);
    const repository = new CalendarCaptureOutboxRepository({ db: fake.db } as never);

    await expect(repository.claimNextCancellation(now, 30_000)).resolves.toEqual(
      expect.objectContaining({ commandId: 'command-exact-expiry', leaseGeneration: 2 }),
    );
    expect(fake.commands[0].leaseExpiresAt).toEqual(new Date('2026-07-11T09:30:30.000Z'));
  });
});
