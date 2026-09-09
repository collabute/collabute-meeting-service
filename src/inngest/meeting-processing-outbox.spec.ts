jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'generated-id' }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DrizzleService } from '../database';
import { meetingProcessingOutboxModeFromEnv } from './meeting-processing-config';
import {
  enqueueMeetingProcessingInTransaction,
  isMeetingProcessingDeliveryHandedOff,
  MeetingProcessingOutboxAcknowledger,
} from './meeting-processing-enqueue';
import {
  markActiveMeetingFailedForDeadLetter,
  meetingProcessingDeadLetterMetadata,
  MeetingProcessingOutboxWorker,
  meetingProcessingWorkerConfigFromEnv,
} from './meeting-processing-outbox';

const claim = {
  eventId: 'event-1',
  organizationId: 'org-1',
  meetingId: 'meeting-1',
  processingGeneration: 3,
  transcriptRevisionId: null,
  attemptCount: 1,
  maxAttempts: 3,
  leaseGeneration: 1,
  leaseToken: 'lease-token',
};

describe('MeetingProcessingOutbox', () => {
  it('keeps the recovery worker enabled in every rollout mode', () => {
    expect(meetingProcessingOutboxModeFromEnv({})).toBe('direct');
    expect(meetingProcessingOutboxModeFromEnv({ MEETING_PROCESSING_OUTBOX_MODE: 'invalid' })).toBe(
      'direct',
    );
    expect(
      meetingProcessingWorkerConfigFromEnv({ MEETING_PROCESSING_OUTBOX_MODE: 'outbox' }).enabled,
    ).toBe(true);
    expect(
      meetingProcessingWorkerConfigFromEnv({ MEETING_PROCESSING_OUTBOX_MODE: 'direct' }).enabled,
    ).toBe(true);
  });

  it('enqueues the generation-scoped event in the caller transaction', async () => {
    const onConflictDoNothing = jest.fn();
    const values = jest.fn(() => ({ onConflictDoNothing }));
    await enqueueMeetingProcessingInTransaction(
      { insert: jest.fn(() => ({ values })) } as unknown as Pick<
        DrizzleService['db'],
        'insert'
      >,
      {
        organizationId: 'org-1',
        meetingId: 'meeting-1',
        processingGeneration: 3,
        reason: 'MEETING_ENDED',
        now: new Date('2026-09-09T12:00:00.000Z'),
      },
    );

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        meetingId: 'meeting-1',
        processingGeneration: 3,
        status: 'PENDING',
      }),
    );
    expect(onConflictDoNothing).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.any(Array) }),
    );
  });

  it('claims with row locking and uses SHA-256 lease CAS with bounded terminal retry', () => {
    const source = readFileSync(resolve(__dirname, 'meeting-processing-outbox.ts'), 'utf8');

    expect(source).toContain(".for('update', { skipLocked: true })");
    expect(source).toContain("createHash('sha256')");
    expect(source).toContain('Meeting processing lease CAS lost');
    expect(source).toContain('meeting.processingGeneration !== event.processingGeneration');
    expect(source).toContain("eq(meetingCaptureTranscriptRevisions.status, 'CANONICAL')");
    expect(source).toContain('Meeting processing superseded-event CAS lost');
    expect(source).toContain("status: 'DEAD_LETTER'");
    expect(source).toContain("lastErrorCode: 'PROCESSING_FAILED'");
    expect(source.indexOf('.from(meetings)')).toBeLessThan(
      source.indexOf('.from(meetingCaptureTranscriptRevisions)'),
    );
    const retrySection = source.slice(source.indexOf('async retryOrDeadLetter'));
    expect(retrySection).toContain('await transitionActiveMeetingFailedForDeadLetter(tx, {');
    expect(retrySection).toContain('this.notifyDeadLetterFailure(outcome.failedMeeting)');
    expect(retrySection).not.toContain('enqueueMeetingProcessingInTransaction');
    const completeSection = source.slice(
      source.indexOf('async complete('),
      source.indexOf('async retryOrDeadLetter'),
    );
    expect(completeSection).toContain(
      'eq(meetingProcessingOutbox.leaseGeneration, claim.leaseGeneration)',
    );
    expect(completeSection).toContain(
      'eq(meetingProcessingOutbox.leaseTokenSha256, leaseTokenHash(claim.leaseToken))',
    );
    expect(completeSection).not.toContain('gt(meetingProcessingOutbox.leaseExpiresAt');
  });

  it('fails only the matching active generation without creating recovery work', async () => {
    const returning = jest.fn().mockResolvedValue([{ id: 'meeting-1' }]);
    const where = jest.fn(() => ({ returning }));
    const set = jest.fn(() => ({ where }));
    const update = jest.fn(() => ({ set }));

    await expect(
      markActiveMeetingFailedForDeadLetter(
        { update } as unknown as Pick<DrizzleService['db'], 'update'>,
        {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          processingGeneration: 3,
        },
      ),
    ).resolves.toBe(true);
    expect(set).toHaveBeenCalledWith({ status: 'FAILED' });
  });

  it('leaves a stale or terminal meeting unchanged during dead-letter replay', async () => {
    const returning = jest.fn().mockResolvedValue([]);
    const where = jest.fn(() => ({ returning }));
    const set = jest.fn(() => ({ where }));
    const update = jest.fn(() => ({ set }));

    await expect(
      markActiveMeetingFailedForDeadLetter(
        { update } as unknown as Pick<DrizzleService['db'], 'update'>,
        {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          processingGeneration: 2,
        },
      ),
    ).resolves.toBe(false);
  });

  it('bounds structured dead-letter metadata', () => {
    expect(
      meetingProcessingDeadLetterMetadata(
        {
          ...claim,
          eventId: 'e'.repeat(200),
        },
        'LEASE_EXHAUSTED',
      ),
    ).toEqual(
      expect.objectContaining({
        eventId: 'e'.repeat(128),
        processingGeneration: 3,
        attemptCount: 1,
        errorCode: 'LEASE_EXHAUSTED',
      }),
    );
  });

  it('acknowledges only the exact pending generation after direct delivery', async () => {
    const returning = jest.fn().mockResolvedValue([{ id: 'event-1' }]);
    const where = jest.fn(() => ({ returning }));
    const set = jest.fn(() => ({ where }));
    const update = jest.fn(() => ({ set }));
    const acknowledger = new MeetingProcessingOutboxAcknowledger({
      db: { update },
    } as never);

    await expect(
      acknowledger.acknowledgeDeliveredGeneration(
        {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          processingGeneration: 3,
        },
        new Date('2026-09-09T12:00:00.000Z'),
      ),
    ).resolves.toBe(true);

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'COMPLETED',
        nextRunAt: null,
        completedAt: expect.any(Date),
      }),
    );
  });

  it('treats an exact leased or completed row as safely handed off', async () => {
    expect(isMeetingProcessingDeliveryHandedOff('LEASED')).toBe(true);
    expect(isMeetingProcessingDeliveryHandedOff('COMPLETED')).toBe(true);
    expect(isMeetingProcessingDeliveryHandedOff('PENDING')).toBe(false);

    const returning = jest.fn().mockResolvedValue([]);
    const updateWhere = jest.fn(() => ({ returning }));
    const update = jest.fn(() => ({ set: jest.fn(() => ({ where: updateWhere })) }));
    const limit = jest.fn().mockResolvedValue([{ status: 'LEASED' }]);
    const selectWhere = jest.fn(() => ({ limit }));
    const from = jest.fn(() => ({ where: selectWhere }));
    const select = jest.fn(() => ({ from }));
    const acknowledger = new MeetingProcessingOutboxAcknowledger({
      db: { update, select },
    } as never);

    await expect(
      acknowledger.acknowledgeDeliveredGeneration(
        {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          processingGeneration: 3,
        },
        new Date('2026-09-09T12:00:00.000Z'),
      ),
    ).resolves.toBe(true);
  });

  it('dispatches the stable generation payload then completes its lease', async () => {
    const events = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn().mockResolvedValue(true),
      retryOrDeadLetter: jest.fn(),
    };
    const inngest = { triggerMeetingProcessing: jest.fn().mockResolvedValue(undefined) };
    const worker = new MeetingProcessingOutboxWorker(events, inngest as never, {
      enabled: true,
      workerId: 'worker-1',
      leaseMs: 60_000,
      retryBaseMs: 5_000,
      maxEventsPerTick: 2,
    });

    await expect(worker.runOnce()).resolves.toBe(1);
    expect(inngest.triggerMeetingProcessing).toHaveBeenCalledWith({
      organizationId: 'org-1',
      meetingId: 'meeting-1',
      processingGeneration: 3,
      reindexRevisionId: undefined,
    });
    expect(events.complete).toHaveBeenCalledWith(claim, expect.any(Date));
  });

  it('retries a failed dispatch without completing the lease', async () => {
    const events = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn(),
      retryOrDeadLetter: jest.fn().mockResolvedValue('RETRY_SCHEDULED'),
    };
    const worker = new MeetingProcessingOutboxWorker(
      events,
      { triggerMeetingProcessing: jest.fn().mockRejectedValue(new Error('unavailable')) } as never,
      {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 60_000,
        retryBaseMs: 5_000,
        maxEventsPerTick: 1,
      },
    );

    await expect(worker.runOnce()).resolves.toBe(1);
    expect(events.complete).not.toHaveBeenCalled();
    expect(events.retryOrDeadLetter).toHaveBeenCalledWith(
      claim,
      expect.any(Date),
      expect.any(Date),
    );
  });

  it('treats a false completion CAS as stale without retrying the old claim', async () => {
    const events = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn().mockResolvedValue(false),
      retryOrDeadLetter: jest.fn(),
    };
    const worker = new MeetingProcessingOutboxWorker(
      events,
      { triggerMeetingProcessing: jest.fn().mockResolvedValue(undefined) } as never,
      {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 60_000,
        retryBaseMs: 5_000,
        maxEventsPerTick: 1,
      },
    );

    await expect(worker.runOnce()).resolves.toBe(1);
    expect(events.complete).toHaveBeenCalledWith(claim, expect.any(Date));
    expect(events.retryOrDeadLetter).not.toHaveBeenCalled();
  });
});
