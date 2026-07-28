jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'generated-id' }));

import { createHash } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DrizzleService } from '../../database';
import {
  type ClaimedTranscriptIngestionJob,
  TranscriptIngestionJobRepository,
} from './transcript-ingestion-job.repository';

const claim: ClaimedTranscriptIngestionJob = {
  jobId: 'job-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  attemptId: 'attempt-1',
  artifactId: 'artifact-1',
  providerArtifactId: 'provider-artifact-1',
  providerRecordingId: 'recording-1',
  providerAttemptId: 'provider-attempt-1',
  platform: 'GOOGLE_MEET',
  meetingId: 'meeting-1',
  ownershipGeneration: 2,
  jobLeaseGeneration: 3,
  leaseToken: 'unpersisted-lease-secret',
};

describe('TranscriptIngestionJobRepository lease renewal', () => {
  it('repairs meetings linked to already dead-lettered transcript jobs before claiming', async () => {
    const exhaustedWhere = jest.fn().mockResolvedValue({ rowCount: 0 });
    const meetingWhere = jest.fn().mockResolvedValue({ rowCount: 1 });
    const exhaustedSet = jest.fn(() => ({ where: exhaustedWhere }));
    const meetingSet = jest.fn(() => ({ where: meetingWhere }));
    const tx = {
      update: jest
        .fn()
        .mockReturnValueOnce({ set: exhaustedSet })
        .mockReturnValueOnce({ set: meetingSet }),
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            orderBy: jest.fn(() => ({
              limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([]) })),
            })),
          })),
        })),
      })),
    };
    const repository = new TranscriptIngestionJobRepository({
      db: {
        transaction: async (operation: (transaction: typeof tx) => Promise<unknown>) =>
          operation(tx),
      },
    } as unknown as DrizzleService);
    const now = new Date('2026-07-26T13:22:00.000Z');

    await expect(repository.claimDue('worker-1', now, 90_000)).resolves.toBeNull();

    expect(meetingSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'FAILED',
        updatedAt: now,
      }),
    );
    expect(meetingWhere).toHaveBeenCalledTimes(1);
  });

  it('extends only the claimed lease and never persists the raw token', async () => {
    const where = jest.fn().mockResolvedValue({ rowCount: 1 });
    const set = jest.fn(() => ({ where }));
    const repository = new TranscriptIngestionJobRepository({
      db: { update: jest.fn(() => ({ set })) },
    } as unknown as DrizzleService);
    const now = new Date('2026-07-11T00:00:00.000Z');

    await expect(repository.renewLease(claim, now, 90_000)).resolves.toBe(true);
    expect(set).toHaveBeenCalledWith({
      leaseExpiresAt: new Date('2026-07-11T00:01:30.000Z'),
      updatedAt: now,
    });
    expect(JSON.stringify(set.mock.calls)).not.toContain(claim.leaseToken);
    expect(where).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid renewal duration before issuing a query', async () => {
    const update = jest.fn();
    const repository = new TranscriptIngestionJobRepository({
      db: { update },
    } as unknown as DrizzleService);

    await expect(repository.renewLease(claim, new Date(), 999)).rejects.toThrow(
      /renewal is invalid/,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('reports a stale or recovered token/generation fence without extending it', async () => {
    const where = jest.fn().mockResolvedValue({ rowCount: 0 });
    const repository = new TranscriptIngestionJobRepository({
      db: { update: jest.fn(() => ({ set: jest.fn(() => ({ where })) })) },
    } as unknown as DrizzleService);

    await expect(repository.renewLease(claim, new Date(), 90_000)).resolves.toBe(false);
  });

  it('does not complete when the database rejects an expired lease race', async () => {
    const where = jest.fn().mockResolvedValue({ rowCount: 0 });
    const repository = new TranscriptIngestionJobRepository({
      db: { update: jest.fn(() => ({ set: jest.fn(() => ({ where })) })) },
    } as unknown as DrizzleService);

    await expect(repository.complete(claim, new Date())).resolves.toBe(false);
    // `complete` carries an unexpired database-clock lease predicate, so a
    // concurrent recovery makes this stale mutation a no-op.
    expect(where).toHaveBeenCalledTimes(1);
  });

  it('does not retry or dead-letter when a claimed lease expired before its fenced update', async () => {
    const where = jest.fn().mockResolvedValue({ rowCount: 0 });
    const tokenHash = createHash('sha256').update(claim.leaseToken).digest('hex');
    const current = {
      status: 'LEASED',
      leaseGeneration: claim.jobLeaseGeneration,
      leaseTokenSha256: tokenHash,
      attemptCount: 1,
      maxAttempts: 3,
    };
    const tx = {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([current]) })),
          })),
        })),
      })),
      update: jest.fn(() => ({ set: jest.fn(() => ({ where })) })),
    };
    const repository = new TranscriptIngestionJobRepository({
      db: {
        transaction: async (operation: (transaction: typeof tx) => Promise<unknown>) =>
          operation(tx),
      },
    } as unknown as DrizzleService);

    await expect(
      repository.retryOrDeadLetter(
        claim,
        'PROVIDER_UNAVAILABLE',
        new Date('2026-07-11T00:01:00.000Z'),
        new Date('2026-07-11T00:00:00.000Z'),
      ),
    ).resolves.toBe(false);
    // The row was locked with the matching token/generation, then the final
    // UPDATE lost its DB-clock expiry predicate to a recovery race.
    expect(where).toHaveBeenCalledTimes(1);
  });

  it('marks the linked meeting failed when transcript ingestion terminalises', async () => {
    const tokenHash = createHash('sha256').update(claim.leaseToken).digest('hex');
    const current = {
      status: 'LEASED',
      leaseGeneration: claim.jobLeaseGeneration,
      leaseTokenSha256: tokenHash,
      attemptCount: 1,
      maxAttempts: 3,
    };
    const jobWhere = jest.fn().mockResolvedValue({ rowCount: 1 });
    const meetingWhere = jest.fn().mockResolvedValue({ rowCount: 1 });
    const jobSet = jest.fn(() => ({ where: jobWhere }));
    const meetingSet = jest.fn(() => ({ where: meetingWhere }));
    const tx = {
      select: jest
        .fn()
        .mockReturnValueOnce({
          from: jest.fn(() => ({
            where: jest.fn(() => ({
              limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([current]) })),
            })),
          })),
        })
        .mockReturnValueOnce({
          from: jest.fn(() => ({
            where: jest.fn(() => ({
              limit: jest.fn().mockResolvedValue([{ endedAt: new Date('2026-07-25T12:06:28Z') }]),
            })),
          })),
        }),
      update: jest
        .fn()
        .mockReturnValueOnce({ set: jobSet })
        .mockReturnValueOnce({ set: meetingSet }),
    };
    const repository = new TranscriptIngestionJobRepository({
      db: {
        transaction: async (operation: (transaction: typeof tx) => Promise<unknown>) =>
          operation(tx),
      },
    } as unknown as DrizzleService);
    const now = new Date('2026-07-25T12:06:28.000Z');

    await expect(repository.retryOrDeadLetter(claim, 'PAYLOAD_INVALID', null, now)).resolves.toBe(
      true,
    );

    expect(meetingSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'FAILED',
        actualEnd: now,
        updatedAt: now,
      }),
    );
    expect(meetingWhere).toHaveBeenCalledTimes(1);
  });

  it('does not let a clock-ahead worker reclaim or dead-letter an unexpired lease', async () => {
    const predicateSql: string[] = [];
    const dialect = new PgDialect();
    const recordPredicate = (predicate: unknown): void => {
      predicateSql.push(dialect.sqlToQuery(predicate as SQL).sql);
    };
    const updateWhere = jest
      .fn()
      .mockImplementationOnce(async (predicate: unknown) => {
        recordPredicate(predicate);
        return { rowCount: 0 };
      })
      .mockImplementationOnce(async (predicate: unknown) => {
        recordPredicate(predicate);
        return { rowCount: 1 };
      })
      .mockImplementationOnce(async (predicate: unknown) => {
        recordPredicate(predicate);
        return { rowCount: 1 };
      });
    const selectWhere = jest.fn((predicate: unknown) => {
      recordPredicate(predicate);
      const limit = jest.fn(() => ({ for: lockedRows }));
      return {
        limit,
        orderBy: jest.fn(() => ({ limit })),
      };
    });
    const lockedRows = jest
      .fn()
      .mockResolvedValueOnce([
        {
          id: claim.jobId,
          organizationId: claim.organizationId,
          sessionId: claim.sessionId,
          attemptId: claim.attemptId,
          artifactId: claim.artifactId,
          providerRecordingId: claim.providerRecordingId,
          status: 'LEASED',
          attemptCount: 0,
          maxAttempts: 3,
          leaseGeneration: 1,
        },
      ])
      .mockResolvedValueOnce([
        { meetingId: claim.meetingId, occurrenceId: 'occurrence-1', platform: claim.platform },
      ])
      .mockResolvedValueOnce([{ providerAttemptId: claim.providerAttemptId }])
      .mockResolvedValueOnce([
        {
          type: 'TRANSCRIPT',
          provider: 'recall',
          providerRecordingId: claim.providerRecordingId,
          providerArtifactId: claim.providerArtifactId,
        },
      ])
      .mockResolvedValueOnce([{ ownerMode: 'BOT', state: 'ACTIVE', generation: 4 }]);
    const tx = {
      update: jest.fn(() => ({ set: jest.fn(() => ({ where: updateWhere })) })),
      select: jest.fn(() => ({ from: jest.fn(() => ({ where: selectWhere })) })),
    };
    const repository = new TranscriptIngestionJobRepository({
      db: {
        transaction: async (operation: (transaction: typeof tx) => Promise<unknown>) =>
          operation(tx),
      },
    } as unknown as DrizzleService);

    // Simulate an instance five minutes ahead of the database. Every expired
    // lease predicate must still be rendered against PostgreSQL's clock.
    await expect(
      repository.claimDue('worker-1', new Date('2026-07-11T00:05:00.000Z'), 90_000),
    ).resolves.toMatchObject({ jobId: claim.jobId, jobLeaseGeneration: 2 });

    const leasePredicates = predicateSql.filter((query) => query.includes('lease_expires_at'));
    expect(leasePredicates).toHaveLength(3);
    for (const query of leasePredicates) {
      expect(query).toContain('lease_expires_at" <= clock_timestamp()');
    }
  });
});
