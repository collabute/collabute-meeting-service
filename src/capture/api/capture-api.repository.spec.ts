import { createHash } from 'node:crypto';

jest.mock('../../database', () => ({ DrizzleService: class DrizzleService {} }));

jest.mock('../../database/schema', () => {
  let id = 0;
  const table = (name: string, fields: string[]) =>
    Object.fromEntries([['name', name], ...fields.map((field) => [field, `${name}.${field}`])]);
  return {
    calendarEvents: table('calendar_events', [
      'id',
      'organizationId',
      'userId',
      'endTime',
      'meetingUrl',
      'meetingPlatform',
      'materialChangeVersion',
    ]),
    createId: jest.fn(() => `generated-${++id}`),
    members: table('members', ['id', 'organizationId', 'userId']),
    meetingCapturePolicies: table('policies', [
      'id',
      'organizationId',
      'userId',
      'scope',
      'version',
    ]),
    meetingCaptureConsentReceipts: table('receipts', [
      'id',
      'organizationId',
      'userId',
      'policyId',
      'action',
      'idempotencyKey',
    ]),
    meetingCaptureDisclosures: table('disclosures', [
      'id',
      'surface',
      'publishedAt',
      'expiresAt',
      'revokedAt',
    ]),
    meetingCaptureSessions: table('sessions', [
      'id',
      'organizationId',
      'idempotencyKey',
      'calendarEventId',
      'meetingUrlSha256',
      'createdBy',
    ]),
    meetingCaptureCommands: table('commands', ['id', 'organizationId', 'idempotencyKey']),
    meetingNotes: table('notes', ['organizationId', 'captureSessionId', 'version']),
  };
});

import {
  calendarEvents,
  meetingCaptureCommands,
  meetingCaptureConsentReceipts,
  meetingCaptureDisclosures,
  meetingCapturePolicies,
  meetingCaptureSessions,
  members,
} from '../../database/schema';
import { captureCommandFingerprint } from '../../database/schema/meeting-capture.contracts';
import { DrizzleCaptureApiRepository } from './capture-api.repository';
import {
  CaptureRepositoryConflictError,
  CaptureRepositoryConsentError,
  type CapturePolicyView,
} from './capture-api.types';

function equalsValueFor(condition: unknown, field: string): string | undefined {
  if (!condition || typeof condition !== 'object' || !('queryChunks' in condition))
    return undefined;
  const chunks = (condition as { queryChunks: unknown[] }).queryChunks;
  for (let index = 0; index < chunks.length; index += 1) {
    if (chunks[index] === field && typeof chunks[index + 2] === 'string') {
      return chunks[index + 2] as string;
    }
    const nested = equalsValueFor(chunks[index], field);
    if (nested) return nested;
  }
  return undefined;
}

class FakeQuery<T extends Record<string, unknown>> implements PromiseLike<T[]> {
  private condition: unknown;
  private take: number | undefined;
  private skip = 0;

  constructor(
    private readonly rows: () => T[],
    private readonly tableName?: string,
  ) {}
  where(condition: unknown): this {
    this.condition = condition;
    return this;
  }
  limit(count: number): this {
    this.take = count;
    return this;
  }
  offset(count: number): this {
    this.skip = count;
    return this;
  }
  orderBy(): this {
    return this;
  }
  for(): Promise<T[]> {
    return Promise.resolve(this.resolve());
  }
  then<TResult1 = T[], TResult2 = never>(
    onfulfilled?: ((value: T[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.resolve()).then(onfulfilled, onrejected);
  }

  private resolve(): T[] {
    let rows = this.rows();
    if (this.tableName === 'calendar_events') {
      const userId = equalsValueFor(this.condition, 'calendar_events.userId');
      if (userId) rows = rows.filter((row) => row.userId === userId);
    }
    if (this.tableName === 'commands') {
      const idempotencyKey = equalsValueFor(this.condition, 'commands.idempotencyKey');
      if (idempotencyKey) rows = rows.filter((row) => row.idempotencyKey === idempotencyKey);
    }
    if (this.tableName === 'sessions') {
      const idempotencyKey = equalsValueFor(this.condition, 'sessions.idempotencyKey');
      if (idempotencyKey) rows = rows.filter((row) => row.idempotencyKey === idempotencyKey);
      const calendarEventId = equalsValueFor(this.condition, 'sessions.calendarEventId');
      if (calendarEventId) {
        rows = rows.filter((row) => row.calendarEventId === calendarEventId);
      }
    }
    return rows.slice(this.skip, this.take === undefined ? undefined : this.skip + this.take);
  }
}

const organizationPolicy = {
  id: 'policy-org',
  organizationId: 'org-1',
  userId: null,
  scope: 'ORGANIZATION',
  version: 3,
  mode: 'ALL_ELIGIBLE',
  provider: 'recall',
  botDisplayName: 'Collabute Notetaker',
  captureVideo: false,
  retentionHours: 168,
  joinLeadSeconds: 0,
  consentVersion: 'v1',
  createdAt: new Date('2026-07-11T00:00:00.000Z'),
  updatedAt: new Date('2026-07-11T00:00:00.000Z'),
} as const;

function policyView(policy: CapturePolicyView = organizationPolicy): CapturePolicyView {
  return {
    id: policy.id,
    scope: policy.scope,
    mode: policy.mode,
    botDisplayName: policy.botDisplayName,
    captureVideo: policy.captureVideo,
    retentionHours: policy.retentionHours,
    joinLeadSeconds: policy.joinLeadSeconds,
    consentVersion: policy.consentVersion,
    version: policy.version,
    updatedAt: policy.updatedAt,
  };
}

function fakeDatabase(options: {
  policies?: Array<Record<string, unknown>>;
  disclosures?: Array<Record<string, unknown>>;
  receipts?: Array<Record<string, unknown>>;
  commands?: Array<Record<string, unknown>>;
  sessions?: Array<Record<string, unknown>>;
  calendarEvents?: Array<Record<string, unknown>>;
  failSessionInsert?: boolean;
  failPolicyCas?: boolean;
}) {
  const now = new Date('2026-07-11T00:00:00.000Z');
  const committed = {
    policies: structuredClone(options.policies ?? []),
    disclosures: structuredClone(
      options.disclosures ?? [
        {
          id: 'disclosure-web-v1',
          surface: 'WEB',
          version: 'v1',
          sha256: 'a'.repeat(64),
          documentUrl: 'https://collabute.ai/legal/meeting-capture-v1',
          publishedAt: new Date('2026-07-01T00:00:00.000Z'),
          expiresAt: null,
          revokedAt: null,
        },
      ],
    ),
    receipts: structuredClone(
      options.receipts ?? [
        {
          id: 'receipt-1',
          organizationId: 'org-1',
          userId: 'user-1',
          disclosureId: 'disclosure-web-v1',
          surface: 'WEB',
          acceptedClientSessionId: 'client-session-1',
          action: 'GRANTED',
          disclosureVersion: 'v1',
          disclosureSha256: 'a'.repeat(64),
          acceptedAt: now,
          expiresAt: new Date('2027-07-11T00:00:00.000Z'),
          revokedAt: null,
          occurredAt: now,
        },
      ],
    ) as Array<Record<string, unknown>>,
    sessions: structuredClone(options.sessions ?? []) as Array<Record<string, unknown>>,
    commands: [...(options.commands ?? [])],
    calendarEvents: structuredClone(options.calendarEvents ?? []),
  };
  const operations: string[] = [];
  const db = {
    transaction: jest.fn(async <T>(callback: (tx: unknown) => Promise<T>) => {
      const working = structuredClone(committed);
      const tx = {
        execute: jest.fn(async () => {
          operations.push('advisory-lock');
          return [];
        }),
        select: () => ({
          from: (table: unknown) =>
            new FakeQuery(
              () => {
                if (table === members)
                  return [{ id: 'member-1', organizationId: 'org-1', userId: 'user-1' }];
                if (table === meetingCapturePolicies) return working.policies;
                if (table === meetingCaptureDisclosures) return working.disclosures;
                if (table === meetingCaptureConsentReceipts) return working.receipts;
                if (table === meetingCaptureSessions) return working.sessions;
                if (table === meetingCaptureCommands) return working.commands;
                if (table === calendarEvents) return working.calendarEvents;
                return [];
              },
              table === calendarEvents
                ? 'calendar_events'
                : table === meetingCaptureCommands
                  ? 'commands'
                  : table === meetingCaptureSessions
                    ? 'sessions'
                    : undefined,
            ),
        }),
        insert: (table: unknown) => ({
          values: (values: Record<string, unknown>) => {
            const apply = () => {
              if (table === meetingCaptureConsentReceipts) {
                operations.push('receipt');
                const row = { ...values, occurredAt: new Date('2026-07-11T00:01:00.000Z') };
                working.receipts.push(row);
                return [row];
              }
              if (table === meetingCapturePolicies) {
                operations.push('policy-insert');
                working.policies.push(values);
              }
              if (table === meetingCaptureSessions) {
                operations.push('session');
                if (options.failSessionInsert) throw new Error('session insert failed');
                working.sessions.push(values);
              }
              if (table === meetingCaptureCommands) {
                operations.push('command');
                working.commands.push({
                  status: 'PENDING',
                  createdAt: new Date(),
                  updatedAt: new Date(),
                  ...values,
                });
              }
              return [];
            };
            return {
              then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
                Promise.resolve().then(apply).then(resolve, reject),
              returning: async () => apply(),
            };
          },
        }),
        update: (table: unknown) => ({
          set: (values: Record<string, unknown>) => ({
            where: () => ({
              returning: async () => {
                if (table !== meetingCapturePolicies || options.failPolicyCas) return [];
                operations.push('policy-update');
                Object.assign(working.policies[0], values, {
                  version: Number(working.policies[0]?.version ?? 0) + 1,
                });
                return [{ id: working.policies[0]?.id }];
              },
            }),
          }),
        }),
      };
      const result = await callback(tx);
      Object.assign(committed, working);
      return result;
    }),
    select: () => ({ from: () => new FakeQuery(() => committed.commands) }),
  };
  return { db, committed, operations };
}

function manualInput(policy: CapturePolicyView) {
  return {
    organizationId: 'org-1',
    userId: 'user-1',
    surface: 'WEB' as const,
    clientSessionId: 'client-session-1',
    idempotencyKey: 'manual-request-123',
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    platform: 'GOOGLE_MEET' as const,
    policy,
    consent: null,
  };
}

describe('DrizzleCaptureApiRepository transaction boundaries', () => {
  it('offers retry, not cancel, for partially completed captures', () => {
    const repository = new DrizzleCaptureApiRepository({ db: {} } as never);
    const publicActions = (
      repository as unknown as {
        publicActions(status: string): readonly ('CANCEL' | 'RETRY' | 'REJOIN')[];
      }
    ).publicActions('PARTIAL');

    expect(publicActions).toEqual(['RETRY']);
  });

  it('denies an organization snapshot when a user override is effective in the reservation tx', async () => {
    const userOverride = {
      ...organizationPolicy,
      id: 'policy-user',
      userId: 'user-1',
      scope: 'USER',
      version: 1,
      mode: 'DISABLED',
    };
    const fake = fakeDatabase({ policies: [organizationPolicy, userOverride] });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);

    await expect(repository.reserveManual(manualInput(policyView()))).rejects.toBeInstanceOf(
      CaptureRepositoryConsentError,
    );
    expect(fake.committed.sessions).toHaveLength(0);
    expect(fake.committed.commands).toHaveLength(0);
  });

  it('rejects a stale selected policy version before snapshot or command writes', async () => {
    const fake = fakeDatabase({ policies: [{ ...organizationPolicy, version: 4 }] });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);
    await expect(repository.reserveManual(manualInput(policyView()))).rejects.toBeInstanceOf(
      CaptureRepositoryConsentError,
    );
    expect(fake.operations).toEqual([]);
  });

  it('creates an immutable session snapshot and command from the current server receipt', async () => {
    const askPolicy = { ...organizationPolicy, mode: 'ASK_EACH' as const };
    const fake = fakeDatabase({ policies: [askPolicy] });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);
    await repository.reserveManual({
      ...manualInput(policyView(askPolicy)),
    });
    expect(fake.operations).toEqual(['session', 'command']);
    expect(fake.committed.sessions[0]).toEqual(
      expect.objectContaining({
        consentActionSnapshot: 'GRANTED',
        consentDisclosureVersion: 'v1',
      }),
    );
    expect(fake.committed.commands[0]).toEqual(
      expect.objectContaining({
        actorKind: 'USER',
        actorMembershipIdSnapshot: 'member-1',
        actorUserIdSnapshot: 'user-1',
        status: 'CANCELLED',
        nextRunAt: null,
        processedAt: expect.any(Date),
      }),
    );
  });

  it('persists an installation-bound browser receipt independently of the web policy disclosure version', async () => {
    const browserDisclosure = {
      id: 'disclosure-browser-v2',
      surface: 'BROWSER_EXTENSION',
      version: 'browser-v2',
      sha256: 'b'.repeat(64),
      documentUrl: 'https://collabute.ai/legal/browser-speaker-labels-v2',
      publishedAt: new Date('2026-07-10T00:00:00.000Z'),
      expiresAt: null,
      revokedAt: null,
    };
    const fake = fakeDatabase({
      policies: [organizationPolicy],
      disclosures: [browserDisclosure],
      receipts: [
        {
          id: 'receipt-browser-v2',
          organizationId: 'org-1',
          userId: 'user-1',
          disclosureId: browserDisclosure.id,
          surface: 'BROWSER_EXTENSION',
          acceptedClientSessionId: 'browser-installation-1',
          action: 'GRANTED',
          disclosureVersion: browserDisclosure.version,
          disclosureSha256: browserDisclosure.sha256,
          acceptedAt: new Date('2026-07-11T00:00:00.000Z'),
          expiresAt: new Date('2027-07-11T00:00:00.000Z'),
          revokedAt: null,
          occurredAt: new Date('2026-07-11T00:00:00.000Z'),
        },
      ],
    });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);
    await repository.reserveManual({
      ...manualInput(policyView()),
      surface: 'BROWSER_EXTENSION',
      clientSessionId: 'browser-installation-1',
      source: 'BROWSER',
    });
    expect(fake.operations).toEqual(['advisory-lock', 'session', 'command']);
    expect(fake.committed.sessions[0]).toEqual(
      expect.objectContaining({
        consentDisclosureVersion: 'browser-v2',
      }),
    );
  });

  it('reuses the synced calendar capture session instead of creating a parallel meeting path', async () => {
    const meetingUrl = 'https://meet.google.com/abc-defg-hij';
    const fake = fakeDatabase({
      policies: [organizationPolicy],
      calendarEvents: [
        {
          id: 'calendar-event-1',
          organizationId: 'org-1',
          userId: 'user-1',
          meetingUrl,
          meetingPlatform: 'GOOGLE_MEET',
        },
      ],
      sessions: [
        {
          id: 'calendar-session-1',
          organizationId: 'org-1',
          createdBy: 'user-1',
          calendarEventId: 'calendar-event-1',
          meetingUrlSha256: createHash('sha256').update(meetingUrl).digest('hex'),
          idempotencyKey: 'calendar-plan-1',
        },
      ],
    });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);

    await expect(
      repository.reserveManual({
        ...manualInput(policyView()),
        calendarEventId: 'calendar-event-1',
      }),
    ).resolves.toMatchObject({ captureId: 'calendar-session-1' });
    expect(fake.operations).toEqual(['command']);
    expect(fake.committed.sessions).toHaveLength(1);
  });

  it('rolls back ASK_EACH receipt when session reservation fails', async () => {
    const askPolicy = { ...organizationPolicy, mode: 'ASK_EACH' as const };
    const fake = fakeDatabase({ policies: [askPolicy], failSessionInsert: true });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);
    await expect(
      repository.reserveManual({
        ...manualInput(policyView(askPolicy)),
      }),
    ).rejects.toThrow('session insert failed');
    // The pre-existing server-issued receipt remains; reservation itself must
    // not create or mutate consent when the session write rolls back.
    expect(fake.committed.receipts).toHaveLength(1);
    expect(fake.committed.sessions).toHaveLength(0);
    expect(fake.committed.commands).toHaveLength(0);
  });

  it('rolls back a policy consent receipt when the version CAS loses', async () => {
    const fake = fakeDatabase({ policies: [organizationPolicy], failPolicyCas: true });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);
    await expect(
      repository.updatePolicy({
        organizationId: 'org-1',
        actorUserId: 'user-1',
        scope: 'ORGANIZATION',
        expectedVersion: 3,
        mode: 'ASK_EACH',
        botDisplayName: 'Collabute Notetaker',
        captureVideo: false,
        retentionHours: 168,
        joinLeadSeconds: 0,
        consentVersion: 'v2',
      }),
    ).rejects.toBeInstanceOf(CaptureRepositoryConflictError);
    // Policy CAS failure cannot synthesize or mutate a consent receipt.
    expect(fake.committed.receipts).toHaveLength(1);
    expect(fake.committed.policies[0]?.version).toBe(3);
  });

  it('reserves fresh plans for existing upcoming events when automatic policy is enabled', async () => {
    const fake = fakeDatabase({
      calendarEvents: [
        {
          id: 'calendar-event-1',
          organizationId: 'org-1',
          userId: 'user-1',
          endTime: new Date('2026-07-12T12:00:00.000Z'),
          materialChangeVersion: 2,
        },
      ],
    });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);

    await repository.updatePolicy({
      organizationId: 'org-1',
      actorUserId: 'user-1',
      scope: 'USER',
      expectedVersion: 1,
      mode: 'ALL_ELIGIBLE',
      botDisplayName: 'Collabute Notetaker',
      captureVideo: false,
      retentionHours: 168,
      joinLeadSeconds: 0,
      consentVersion: 'v1',
    });

    expect(fake.operations).toEqual(['policy-insert', 'command']);
    expect(fake.committed.commands[0]).toEqual(
      expect.objectContaining({
        calendarEventId: 'calendar-event-1',
        targetKind: 'CALENDAR',
        status: 'PENDING',
        requestPayload: { materialChangeVersion: 2 },
      }),
    );
    expect(String(fake.committed.commands[0]?.idempotencyKey)).toMatch(/^calendar-policy-plan:/);
  });

  it('backfills every upcoming workspace event when an organization policy enables automation', async () => {
    const calendarEvents = Array.from({ length: 201 }, (_, index) => ({
      id: `calendar-event-${String(index).padStart(3, '0')}`,
      organizationId: 'org-1',
      userId: index % 2 === 0 ? 'user-1' : 'user-2',
      endTime: new Date('2026-07-12T12:00:00.000Z'),
      materialChangeVersion: 2,
    }));
    const fake = fakeDatabase({ calendarEvents });
    const repository = new DrizzleCaptureApiRepository({ db: fake.db } as never);

    await repository.updatePolicy({
      organizationId: 'org-1',
      actorUserId: 'user-1',
      scope: 'ORGANIZATION',
      expectedVersion: 1,
      mode: 'ALL_ELIGIBLE',
      botDisplayName: 'Collabute Notetaker',
      captureVideo: false,
      retentionHours: 168,
      joinLeadSeconds: 0,
      consentVersion: 'v1',
    });

    expect(fake.committed.commands).toHaveLength(201);
    expect(fake.committed.commands.map((command) => command.calendarEventId)).toContain(
      'calendar-event-200',
    );
  });

  it('returns an exact replay and rejects the same key with a different fingerprint', async () => {
    const fingerprint = captureCommandFingerprint({
      type: 'PLAN',
      target: { kind: 'MANUAL' },
      payloadVersion: 1,
      payload: {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        platform: 'GOOGLE_MEET',
      },
    });
    const existing = {
      id: 'command-existing',
      organizationId: 'org-1',
      idempotencyKey: 'manual-request-123',
      requestFingerprint: fingerprint,
      status: 'PENDING',
    };
    const exact = fakeDatabase({ policies: [organizationPolicy], commands: [existing] });
    const repository = new DrizzleCaptureApiRepository({ db: exact.db } as never);
    await expect(repository.reserveManual(manualInput(policyView()))).resolves.toEqual({
      commandId: 'command-existing',
      status: 'PENDING',
      replayed: true,
      captureId: null,
    });

    const conflict = fakeDatabase({
      policies: [organizationPolicy],
      commands: [{ ...existing, requestFingerprint: 'b'.repeat(64) }],
    });
    await expect(
      new DrizzleCaptureApiRepository({ db: conflict.db } as never).reserveManual(
        manualInput(policyView()),
      ),
    ).rejects.toBeInstanceOf(CaptureRepositoryConflictError);
  });

  it('recovers the session for a legacy unlinked manual replay', async () => {
    const fingerprint = captureCommandFingerprint({
      type: 'PLAN',
      target: { kind: 'MANUAL' },
      payloadVersion: 1,
      payload: {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        platform: 'GOOGLE_MEET',
      },
    });
    const fake = fakeDatabase({
      policies: [organizationPolicy],
      commands: [
        {
          id: 'command-existing',
          organizationId: 'org-1',
          idempotencyKey: 'manual-request-123',
          requestFingerprint: fingerprint,
          status: 'CANCELLED',
          sessionId: null,
        },
      ],
      sessions: [
        {
          id: 'session-existing',
          organizationId: 'org-1',
          idempotencyKey: 'manual-request-123',
        },
      ],
    });

    await expect(
      new DrizzleCaptureApiRepository({ db: fake.db } as never).reserveManual(
        manualInput(policyView()),
      ),
    ).resolves.toEqual({
      commandId: 'command-existing',
      status: 'CANCELLED',
      replayed: true,
      captureId: 'session-existing',
    });
  });

  it('replays a manual request that converged onto a calendar-owned session', async () => {
    const meetingUrl = 'https://meet.google.com/abc-defg-hij';
    const fingerprint = captureCommandFingerprint({
      type: 'PLAN',
      target: { kind: 'MANUAL' },
      payloadVersion: 1,
      payload: {
        meetingUrl,
        platform: 'GOOGLE_MEET',
        calendarEventId: 'calendar-event-1',
      },
    });
    const fake = fakeDatabase({
      policies: [organizationPolicy],
      commands: [
        {
          id: 'command-existing',
          organizationId: 'org-1',
          idempotencyKey: 'manual-request-123',
          requestFingerprint: fingerprint,
          status: 'CANCELLED',
          sessionId: null,
        },
      ],
      sessions: [
        {
          id: 'calendar-session-1',
          organizationId: 'org-1',
          createdBy: 'user-1',
          calendarEventId: 'calendar-event-1',
          meetingUrlSha256: createHash('sha256').update(meetingUrl).digest('hex'),
          idempotencyKey: 'calendar-plan-1',
        },
      ],
    });

    await expect(
      new DrizzleCaptureApiRepository({ db: fake.db } as never).reserveManual({
        ...manualInput(policyView()),
        calendarEventId: 'calendar-event-1',
      }),
    ).resolves.toEqual({
      commandId: 'command-existing',
      status: 'CANCELLED',
      replayed: true,
      captureId: 'calendar-session-1',
    });
  });

  it('projects the meeting target and actionable provider failure without exposing raw errors', () => {
    const repository = new DrizzleCaptureApiRepository({ db: {} } as never);
    const project = (
      repository as unknown as {
        mapSession: (row: Record<string, unknown>) => Record<string, unknown>;
      }
    ).mapSession.bind(repository);
    const base = {
      id: 'capture-1',
      meetingId: null,
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      calendarEventId: null,
      platform: 'GOOGLE_MEET',
      source: 'MANUAL',
      scheduledJoinAt: null,
      requestedAt: new Date('2026-07-24T08:00:00.000Z'),
      startedAt: null,
      endedAt: null,
      version: 1,
      lastProviderCode: 'fatal',
      lastError: 'provider returned an unsafe internal diagnostic',
    };

    expect(
      project({
        ...base,
        status: 'FAILED',
        lastProviderSubCode: 'recording_permission_denied',
      }),
    ).toEqual(
      expect.objectContaining({
        meetingUrl: base.meetingUrl,
        meetingHost: 'meet.google.com',
        failureCode: 'recording_permission_denied',
        failureMessage: 'Allow Collabute Notetaker to record in the meeting, then retry.',
      }),
    );

    expect(
      project({
        ...base,
        status: 'FAILED',
        lastProviderCode: null,
        lastProviderSubCode: null,
        lastError: 'unsafe internal diagnostic with spaces',
      }),
    ).toEqual(
      expect.objectContaining({
        failureCode: 'CAPTURE_FAILED',
        failureMessage:
          'The notetaker could not complete this meeting. Retry while the meeting link is active.',
      }),
    );
  });
});
