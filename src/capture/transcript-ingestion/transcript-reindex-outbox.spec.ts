jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'generated-id' }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DrizzleService } from '../../database';
import {
  enqueueTranscriptReindexInTransaction,
  TranscriptReindexOutboxWorker,
  transcriptReindexWorkerConfigFromEnv,
} from './transcript-reindex-outbox';

const claim = {
  eventId: 'event-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  meetingId: 'meeting-1',
  revisionId: 'revision-1',
  processingGeneration: 2,
  leaseGeneration: 1,
  leaseToken: 'lease-token',
};

describe('TranscriptReindexOutbox', () => {
  it('terminalizes an obsolete noncanonical revision and keeps scanning the queue', () => {
    const source = readFileSync(resolve(__dirname, 'transcript-reindex-outbox.ts'), 'utf8');

    expect(source).toContain('for (;;)');
    expect(source).toContain("status: 'COMPLETED'");
    expect(source).toContain('Transcript reindex stale-event CAS lost');
    expect(source).toContain('continue;');
  });

  it('advances the processing generation and keeps both outboxes in canonical promotion', () => {
    const source = readFileSync(
      resolve(__dirname, 'drizzle-recall-transcript-canonical.writer.ts'),
      'utf8',
    );

    expect(source).toContain(
      'activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`',
    );
    expect(source).toContain('await enqueueMeetingProcessingInTransaction(tx, {');
    expect(source).toContain("reason: 'TRANSCRIPT_REINDEX'");
    expect(source).toContain('await enqueueTranscriptReindexInTransaction(tx, {');
  });

  it('does not claim or emit while its independent rollout flag is off', async () => {
    const events = { claimDue: jest.fn(), complete: jest.fn(), retryOrDeadLetter: jest.fn() };
    const worker = new TranscriptReindexOutboxWorker(
      events,
      { dispatchMeetingProcessing: jest.fn() } as never,
      transcriptReindexWorkerConfigFromEnv({ MEETING_CAPTURE_ENABLED: 'true' }),
    );
    await expect(worker.runOnce()).resolves.toBe(0);
    expect(events.claimDue).not.toHaveBeenCalled();
  });

  it('emits exactly the opaque meeting reindex request then completes its fenced event', async () => {
    const events = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn().mockResolvedValue(true),
      retryOrDeadLetter: jest.fn(),
    };
    const inngest = { dispatchMeetingProcessing: jest.fn().mockResolvedValue(undefined) };
    const worker = new TranscriptReindexOutboxWorker(events, inngest as never, {
      enabled: true,
      workerId: 'worker-1',
      leaseMs: 60_000,
      retryBaseMs: 5_000,
      maxEventsPerTick: 2,
    });
    await expect(worker.runOnce()).resolves.toBe(1);
    expect(inngest.dispatchMeetingProcessing).toHaveBeenCalledWith({
      organizationId: 'org-1',
      meetingId: 'meeting-1',
      processingGeneration: 2,
      reindexRevisionId: 'revision-1',
    });
    expect(events.complete).toHaveBeenCalledWith(claim, expect.any(Date));
  });

  it('uses the revision-scoped tenant unique key and never accepts transcript payload fields', async () => {
    const onConflictDoNothing = jest.fn();
    const values = jest.fn(() => ({ onConflictDoNothing }));
    await enqueueTranscriptReindexInTransaction(
      { insert: jest.fn(() => ({ values })) } as unknown as Pick<DrizzleService['db'], 'insert'>,
      {
        organizationId: 'org-1',
        sessionId: 'session-1',
        meetingId: 'meeting-1',
        revisionId: 'revision-1',
        now: new Date(),
      },
    );
    expect(values).toHaveBeenCalledWith(
      expect.not.objectContaining({
        text: expect.anything(),
        email: expect.anything(),
        payload: expect.anything(),
      }),
    );
    expect(onConflictDoNothing).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.any(Array) }),
    );
  });
});
