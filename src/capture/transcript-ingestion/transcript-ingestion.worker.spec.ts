import type { ClaimedTranscriptIngestionJob } from './transcript-ingestion-job.repository';
import {
  TranscriptIngestionWorker,
  transcriptIngestionWorkerConfigFromEnv,
} from './transcript-ingestion.worker';

const claim: ClaimedTranscriptIngestionJob = {
  jobId: 'job-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  attemptId: 'attempt-1',
  artifactId: 'artifact-1',
  providerArtifactId: 'provider-artifact-1',
  providerRecordingId: 'recording-1',
  providerAttemptId: 'bot-1',
  platform: 'GOOGLE_MEET',
  meetingId: 'meeting-1',
  ownershipGeneration: 3,
  jobLeaseGeneration: 2,
  leaseToken: 'lease-secret',
};

describe('TranscriptIngestionWorker', () => {
  it('does not claim jobs while its independent rollout flag is off', async () => {
    const jobs = { claimDue: jest.fn(), complete: jest.fn(), retryOrDeadLetter: jest.fn() };
    const worker = new TranscriptIngestionWorker(
      jobs as never,
      { execute: jest.fn() },
      transcriptIngestionWorkerConfigFromEnv({ MEETING_CAPTURE_ENABLED: 'true' }),
    );
    await expect(worker.runOnce()).resolves.toBe(0);
    expect(jobs.claimDue).not.toHaveBeenCalled();
  });

  it('processes a bounded claim and completes with its lease fence', async () => {
    const jobs = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn().mockResolvedValue(true),
      retryOrDeadLetter: jest.fn(),
    };
    const executor = { execute: jest.fn().mockResolvedValue(undefined) };
    const worker = new TranscriptIngestionWorker(jobs as never, executor, {
      enabled: true,
      workerId: 'worker-1',
      leaseMs: 90_000,
      retryBaseMs: 5_000,
      maxJobsPerTick: 2,
      operationTimeoutMs: 72_000,
    });
    await expect(worker.runOnce(new Date('2026-07-11T00:00:00.000Z'))).resolves.toBe(1);
    expect(executor.execute).toHaveBeenCalledWith(claim, expect.any(AbortSignal));
    expect(jobs.complete).toHaveBeenCalledWith(claim, expect.any(Date));
    expect(jobs.retryOrDeadLetter).not.toHaveBeenCalled();
  });

  it('does not retry malformed provider content and keeps the exact lease claim', async () => {
    const jobs = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn(),
      retryOrDeadLetter: jest.fn().mockResolvedValue(true),
    };
    const worker = new TranscriptIngestionWorker(
      jobs as never,
      { execute: jest.fn().mockRejectedValue(new Error('Recall transcript parse failed')) },
      {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 90_000,
        retryBaseMs: 5_000,
        maxJobsPerTick: 1,
        operationTimeoutMs: 72_000,
      },
    );
    await worker.runOnce(new Date('2026-07-11T00:00:00.000Z'));
    expect(jobs.retryOrDeadLetter).toHaveBeenCalledWith(
      claim,
      'PAYLOAD_INVALID',
      null,
      expect.any(Date),
    );
  });

  it('retries a completed transcript artifact while Recall still returns an empty body', async () => {
    const jobs = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn(),
      retryOrDeadLetter: jest.fn().mockResolvedValue(true),
    };
    const worker = new TranscriptIngestionWorker(
      jobs as never,
      {
        execute: jest
          .fn()
          .mockRejectedValue(new Error('Recall transcript artifact is not ready')),
      },
      {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 90_000,
        retryBaseMs: 5_000,
        maxJobsPerTick: 1,
        operationTimeoutMs: 72_000,
      },
    );

    await worker.runOnce(new Date('2026-07-25T12:06:28.000Z'));

    expect(jobs.retryOrDeadLetter).toHaveBeenCalledWith(
      claim,
      'ARTIFACT_NOT_READY',
      new Date('2026-07-25T12:06:38.000Z'),
      expect.any(Date),
    );
  });

  it('does not race a second local tick while a leased claim is still executing', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const jobs = {
      claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: jest.fn().mockResolvedValue(true),
      retryOrDeadLetter: jest.fn(),
    };
    const worker = new TranscriptIngestionWorker(
      jobs as never,
      { execute: jest.fn(async () => pending) },
      {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 90_000,
        retryBaseMs: 5_000,
        maxJobsPerTick: 1,
        operationTimeoutMs: 72_000,
      },
    );
    const first = worker.runOnce();
    await Promise.resolve();
    await expect(worker.runOnce()).resolves.toBe(0);
    expect(jobs.claimDue).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toBe(1);
  });

  it('bounds an operation before its lease and lets the durable lease recover after timeout', async () => {
    jest.useFakeTimers();
    try {
      const jobs = {
        claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
        renewLease: jest.fn().mockResolvedValue(true),
        complete: jest.fn(),
        retryOrDeadLetter: jest.fn().mockResolvedValue(true),
      };
      const executor = {
        execute: jest.fn(
          async (_claim: ClaimedTranscriptIngestionJob, signal?: AbortSignal) =>
            new Promise<void>((_resolve, reject) =>
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
            ),
        ),
      };
      const worker = new TranscriptIngestionWorker(jobs as never, executor, {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 1_000,
        retryBaseMs: 5_000,
        maxJobsPerTick: 1,
        operationTimeoutMs: 800,
      });

      const running = worker.runOnce(new Date('2026-07-11T00:00:00.000Z'));
      await jest.advanceTimersByTimeAsync(800);
      await expect(running).resolves.toBe(1);
      expect(jobs.renewLease).toHaveBeenCalledWith(
        claim,
        expect.any(Date),
        1_000,
        expect.any(Date),
      );
      expect(jobs.complete).not.toHaveBeenCalled();
      expect(jobs.retryOrDeadLetter).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('yields at its deadline and stops renewing even when the executor ignores AbortSignal', async () => {
    jest.useFakeTimers();
    try {
      const jobs = {
        claimDue: jest.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
        renewLease: jest.fn().mockResolvedValue(true),
        complete: jest.fn(),
        retryOrDeadLetter: jest.fn(),
      };
      const executor = {
        // This simulates a broken transport/persistence dependency. It neither
        // resolves nor observes abort, so the worker must still release its
        // own control flow and leave the durable lease for recovery.
        execute: jest.fn(() => new Promise<void>(() => undefined)),
      };
      const worker = new TranscriptIngestionWorker(jobs as never, executor, {
        enabled: true,
        workerId: 'worker-1',
        leaseMs: 1_000,
        retryBaseMs: 5_000,
        maxJobsPerTick: 1,
        operationTimeoutMs: 800,
      });

      const running = worker.runOnce(new Date('2026-07-11T00:00:00.000Z'));
      await jest.advanceTimersByTimeAsync(800);
      await expect(running).resolves.toBe(1);
      const renewalsAtDeadline = jobs.renewLease.mock.calls.length;

      await jest.advanceTimersByTimeAsync(5_000);
      expect(executor.execute).toHaveBeenCalledWith(claim, expect.any(AbortSignal));
      expect(jobs.renewLease.mock.calls.length).toBe(renewalsAtDeadline);
      expect(jobs.complete).not.toHaveBeenCalled();
      expect(jobs.retryOrDeadLetter).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
