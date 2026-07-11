jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'generated_id' }));

import type { DrizzleService } from '../../database';
import { CaptureAttemptNotFoundError } from './capture-persistence.types';
import { CapturePersistenceRepository } from './capture-persistence.repository';

function selectRows(rows: unknown[]) {
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.where = jest.fn(() => chain);
  chain.limit = jest.fn().mockResolvedValue(rows);
  return chain;
}

function lockedRows(rows: unknown[]) {
  const chain: Record<string, jest.Mock> & PromiseLike<unknown[]> = {
    from: jest.fn(),
    where: jest.fn(),
    limit: jest.fn(),
    for: jest.fn().mockResolvedValue(rows),
    orderBy: jest.fn(),
    then: <TResult1 = unknown[], TResult2 = never>(
      onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) => Promise.resolve(rows).then(onfulfilled, onrejected),
  } as never;
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  chain.orderBy.mockReturnValue(chain);
  return chain;
}

const input = {
  provider: 'recall',
  providerEventId: 'msg_1',
  providerAttemptId: 'bot_1',
  eventType: 'bot.done',
  signatureTimestamp: new Date('2026-07-10T10:00:00Z'),
  payload: { event: 'bot.done' },
  payloadSha256: 'a'.repeat(64),
  event: {
    id: 'msg_1',
    provider: 'recall' as const,
    providerAttemptId: 'bot_1',
    kind: 'ATTEMPT_STATUS' as const,
    occurredAt: '2026-07-10T10:00:00Z',
    status: 'DONE' as const,
    rawCode: 'done',
  },
};

describe('CapturePersistenceRepository durable claim boundary', () => {
  it('fails retryably when provider identity has no stored tenant', async () => {
    const repository = new CapturePersistenceRepository({
      db: { select: jest.fn(() => selectRows([])) },
    } as unknown as DrizzleService);
    await expect(repository.ingestVerifiedWebhook(input)).rejects.toBeInstanceOf(
      CaptureAttemptNotFoundError,
    );
  });

  it('returns duplicate immediately after the provider-event unique claim loses', async () => {
    const insert = jest.fn(() => ({
      values: jest.fn(() => ({
        onConflictDoNothing: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
      })),
    }));
    const transaction = jest.fn(async (callback: (tx: { insert: typeof insert }) => unknown) =>
      callback({ insert }),
    );
    const repository = new CapturePersistenceRepository({
      db: {
        select: jest.fn(() =>
          selectRows([{ attemptId: 'attempt_1', sessionId: 'session_1', organizationId: 'org_1' }]),
        ),
        transaction,
      },
    } as unknown as DrizzleService);

    await expect(repository.ingestVerifiedWebhook(input)).resolves.toEqual({
      status: 'duplicate',
    });
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['CANCEL_REQUESTED', 'attempt'],
    ['CANCEL_REQUESTED', 'artifact'],
    ['CANCELLED', 'attempt'],
    ['CANCELLED', 'artifact'],
  ] as const)(
    'keeps locked %s session dominant when a late %s webhook races cancellation',
    async (sessionStatus, eventKind) => {
      const sets: Record<string, unknown>[] = [];
      let insertCount = 0;
      const tx = {
        insert: jest.fn(() => ({
          values: jest.fn(() => {
            insertCount += 1;
            return {
              onConflictDoNothing: jest.fn(() =>
                insertCount === 1
                  ? { returning: jest.fn().mockResolvedValue([{ id: 'webhook-1' }]) }
                  : {},
              ),
            };
          }),
        })),
        select: jest
          .fn()
          .mockReturnValueOnce(
            lockedRows([
              {
                id: 'attempt_1',
                organizationId: 'org_1',
                sessionId: 'session_1',
                status: 'CREATED',
                rawStatusCode: 'created',
                rawStatusSubCode: null,
              },
            ]),
          )
          .mockReturnValueOnce(
            lockedRows([
              {
                id: 'session_1',
                organizationId: 'org_1',
                status: sessionStatus,
                requiredArtifactTypes: ['TRANSCRIPT'],
                fatalObserved: false,
              },
            ]),
          )
          .mockReturnValueOnce(lockedRows([]))
          .mockReturnValueOnce(lockedRows([])),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            sets.push(values);
            return { where: jest.fn().mockResolvedValue({ rowCount: 1 }) };
          }),
        })),
      };
      const repository = new CapturePersistenceRepository({
        db: {
          select: jest.fn(() =>
            selectRows([
              { attemptId: 'attempt_1', sessionId: 'session_1', organizationId: 'org_1' },
            ]),
          ),
          transaction: jest.fn(async (callback: (value: typeof tx) => unknown) => callback(tx)),
        },
      } as unknown as DrizzleService);
      const lateEvent =
        eventKind === 'attempt'
          ? {
              ...input.event,
              status: 'RECORDING' as const,
              rawCode: 'in_call_recording',
            }
          : {
              id: 'artifact-late',
              provider: 'recall' as const,
              providerAttemptId: 'bot_1',
              kind: 'ARTIFACT_STATUS' as const,
              occurredAt: '2026-07-10T10:00:00Z',
              artifact: {
                id: 'TRANSCRIPT:transcript-1',
                providerArtifactId: 'transcript-1',
                type: 'TRANSCRIPT' as const,
                status: 'AVAILABLE' as const,
                occurredAt: '2026-07-10T10:00:00Z',
                rawCode: 'done',
              },
            };

      await expect(
        repository.ingestVerifiedWebhook({
          ...input,
          event: lateEvent,
        }),
      ).resolves.toMatchObject({ status: 'accepted' });

      expect(sets).toEqual(
        expect.arrayContaining([
          expect.objectContaining(
            eventKind === 'attempt'
              ? { status: 'RECORDING', rawStatusCode: 'in_call_recording' }
              : { status: 'AVAILABLE', rawStatusCode: 'done' },
          ),
          expect.objectContaining({ status: sessionStatus, fatalObserved: false }),
        ]),
      );
      expect(sets).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: 'ACTIVE' }),
          expect.objectContaining({ status: 'PROCESSING' }),
          expect.objectContaining({ status: 'COMPLETED' }),
        ]),
      );
    },
  );
});
