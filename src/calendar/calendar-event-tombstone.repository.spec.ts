jest.mock('../database', () => ({
  DrizzleService: class DrizzleService {},
  calendarEvents: {
    id: 'calendar_event_id',
    userId: 'calendar_user_id',
    organizationId: 'calendar_organization_id',
    provider: 'calendar_provider',
    externalEventId: 'calendar_external_event_id',
    materialChangeVersion: 'calendar_material_change_version',
  },
}));

import { calendarEvents } from '../database';
import { CalendarEventTombstoneRepository } from './calendar-event-tombstone.repository';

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
    eventStatus: 'confirmed',
    isDismissed: false,
    materialChangeVersion: 1,
    materialChangedAt: null,
    ...overrides,
  } as CalendarEvent;
}

function fakeDatabase(events: CalendarEvent[]) {
  let transactionCount = 0;
  let updateCount = 0;
  let insertCount = 0;
  let tail = Promise.resolve();

  const tx = {
    select: jest.fn(() => ({
      from: () => new FakeQuery(() => events as never[]),
    })),
    update: jest.fn(() => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          updateCount += 1;
          const current = events[0];
          if (!current) return { rowCount: 0 };
          Object.assign(current, values, {
            materialChangeVersion: current.materialChangeVersion + 1,
          });
          return { rowCount: 1 };
        },
      }),
    })),
    insert: jest.fn(() => {
      insertCount += 1;
      return { values: async () => undefined };
    }),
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

  return { db, events, counts: () => ({ transactionCount, updateCount, insertCount }) };
}

describe('CalendarEventTombstoneRepository', () => {
  const now = new Date('2026-07-11T09:30:00.000Z');
  const input = {
    userId: 'user-1',
    organizationId: 'org-1',
    provider: 'google' as const,
    externalEventId: 'external-1',
    now,
  };

  it('soft-tombstones a provider-deleted event without writing any other rows', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarEventTombstoneRepository({ db: fake.db } as never);

    const result = await repository.tombstoneProviderEvent(input);

    expect(result).toEqual({
      calendarEventId: 'event-1',
      materialChangeVersion: 2,
      tombstoned: true,
    });
    expect(fake.counts()).toEqual({ transactionCount: 1, updateCount: 1, insertCount: 0 });
    expect(fake.events[0]).toEqual(
      expect.objectContaining({
        eventStatus: 'cancelled',
        isDismissed: true,
        materialChangedAt: now,
        materialChangeVersion: 2,
      }),
    );
  });

  it('replays a duplicate tombstone without another version bump', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarEventTombstoneRepository({ db: fake.db } as never);

    const first = await repository.tombstoneProviderEvent(input);
    const replay = await repository.tombstoneProviderEvent(input);

    expect(replay).toEqual({ ...first, tombstoned: false });
    expect(fake.events[0].materialChangeVersion).toBe(2);
    expect(fake.counts()).toEqual({ transactionCount: 2, updateCount: 1, insertCount: 0 });
  });

  it('returns null when the provider event is unknown', async () => {
    const fake = fakeDatabase([]);
    const repository = new CalendarEventTombstoneRepository({ db: fake.db } as never);

    await expect(repository.tombstoneProviderEvent(input)).resolves.toBeNull();
    expect(fake.counts().updateCount).toBe(0);
  });

  it('tombstones every event of a disconnected provider', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarEventTombstoneRepository({ db: fake.db } as never);

    const results = await repository.tombstoneProviderEvents({
      userId: 'user-1',
      organizationId: 'org-1',
      provider: 'google',
      now,
    });

    expect(results).toEqual([
      { calendarEventId: 'event-1', materialChangeVersion: 2, tombstoned: true },
    ]);
  });

  it('skips the transaction when no external ids are given', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarEventTombstoneRepository({ db: fake.db } as never);

    await expect(
      repository.tombstoneProviderEventsByExternalIds({
        userId: 'user-1',
        organizationId: 'org-1',
        provider: 'caldav',
        externalEventIds: [],
      }),
    ).resolves.toEqual([]);
    expect(fake.counts().transactionCount).toBe(0);
  });

  it('fails closed before opening a transaction when tenant identity is missing', async () => {
    const fake = fakeDatabase([event()]);
    const repository = new CalendarEventTombstoneRepository({ db: fake.db } as never);

    await expect(
      repository.tombstoneProviderEvents({
        userId: 'user-1',
        organizationId: ' ',
        provider: 'outlook',
      }),
    ).rejects.toThrow('Calendar tombstone requires user and organization identity');
    expect(fake.counts().transactionCount).toBe(0);
  });
});
