import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CronLockService } from '../../scheduled-jobs/cron-lock.service';
import type { MeetingCaptureProvider } from '../provider/meeting-capture-provider';
import type {
  CaptureAttemptLookup,
  CaptureProviderRegistry,
  CaptureReconcileAttempt,
  CaptureSchedulerConfig,
  CaptureSchedulerStore,
} from '../scheduler/capture-scheduler.types';
import {
  CAPTURE_ATTEMPT_LOOKUP,
  CAPTURE_CLOCK,
  CAPTURE_PROVIDER,
  CAPTURE_SCHEDULER_CONFIG,
  CAPTURE_SCHEDULER_STORE,
} from '../scheduler/capture-scheduler.types';

type CaptureClock = () => Date;

@Injectable()
export class CaptureReconciliationService {
  private readonly logger = new Logger(CaptureReconciliationService.name);
  private readonly running = new Set<string>();

  constructor(
    @Inject(CAPTURE_SCHEDULER_STORE) private readonly store: CaptureSchedulerStore,
    @Inject(CAPTURE_PROVIDER) private readonly providers: CaptureProviderRegistry,
    @Inject(CAPTURE_SCHEDULER_CONFIG) private readonly config: CaptureSchedulerConfig,
    @Optional()
    @Inject(CAPTURE_ATTEMPT_LOOKUP)
    private readonly lookup?: CaptureAttemptLookup,
    @Inject(CAPTURE_CLOCK) private readonly clock: CaptureClock = () => new Date(),
    @Optional() private readonly lock?: CronLockService,
  ) {}

  @Cron('*/3 * * * *')
  async reconcileActive(): Promise<number> {
    return this.runTick('meeting-capture-reconcile-active', 170, async () => {
      const now = this.clock();
      const attempts = await this.store.listActiveAttempts(
        new Date(now.getTime() - 2 * 60 * 1000),
        200,
      );
      return this.reconcile(attempts, now);
    });
  }

  @Cron('17 2 * * *')
  async reconcileSevenDayWindow(): Promise<number> {
    return this.runTick('meeting-capture-reconcile-window', 3600, async () => {
      const now = this.clock();
      const attempts = await this.store.listRecentUnresolved(
        new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        1000,
      );
      return this.reconcile(attempts, now);
    });
  }

  @Cron('*/10 * * * *')
  async reconcileArtifactsAndDeletion(): Promise<number> {
    return this.runTick('meeting-capture-reconcile-artifacts', 590, async () => {
      const now = this.clock();
      const attempts = await this.store.listStuckArtifacts(
        new Date(now.getTime() - 10 * 60 * 1000),
        200,
      );
      return this.reconcile(attempts, now, true);
    });
  }

  private async runTick(
    name: string,
    ttlSeconds: number,
    task: () => Promise<number>,
  ): Promise<number> {
    if (!this.config.enabled || this.running.has(name)) return 0;
    this.running.add(name);
    let result = 0;
    try {
      if (!this.lock) return await task();
      await this.lock.withLock(name, ttlSeconds, async () => {
        result = await task();
      });
      return result;
    } finally {
      this.running.delete(name);
    }
  }

  private async reconcile(
    attempts: readonly CaptureReconcileAttempt[],
    now: Date,
    reconcileDeletion = false,
  ): Promise<number> {
    let healed = 0;
    for (const attempt of attempts) {
      try {
        if (!attempt.providerAttemptId) {
          const outcome = await this.lookup?.findByLocalCaptureId(attempt.localCaptureId);
          if (!outcome) continue;
          if (outcome.kind !== 'found') {
            await this.store.resolveUnknownCreate(attempt, outcome, now);
            continue;
          }
          const provider = this.providerFor(outcome.attempt.provider);
          if (!provider) continue;
          const artifacts = await provider.getArtifacts(outcome.attempt.providerAttemptId);
          const replacementRequired =
            attempt.materialChangeVersion !== null &&
            attempt.reservationMaterialChangeVersion !== null &&
            attempt.materialChangeVersion !== attempt.reservationMaterialChangeVersion;
          const applied = await this.store.applyProviderSnapshot(
            attempt,
            outcome.attempt,
            artifacts,
            now,
            replacementRequired,
          );
          if (applied.accepted) {
            if (applied.compensation) {
              await this.cancelResolvedStaleAttempt(provider, outcome.attempt, attempt.attemptId);
              await this.store.confirmProviderCancellation(
                attempt.sessionId,
                applied.compensation === 'replacement',
                now,
                {
                  attemptId: attempt.attemptId,
                  providerAttemptId: outcome.attempt.providerAttemptId,
                },
              );
            }
            healed += 1;
          }
          continue;
        }
        const snapshot = await this.resolveKnownSnapshot(attempt);
        if (!snapshot) continue;
        const provider = this.providerFor(snapshot.provider);
        if (!provider) continue;
        if (attempt.compensationPending) {
          await this.cancelResolvedStaleAttempt(provider, snapshot, attempt.attemptId);
          await this.store.confirmProviderCancellation(
            attempt.sessionId,
            attempt.compensationPending === 'replacement',
            now,
            {
              attemptId: attempt.attemptId,
              providerAttemptId: snapshot.providerAttemptId,
            },
          );
          healed += 1;
          continue;
        }
        const artifacts = await provider.getArtifacts(snapshot.providerAttemptId);
        const applied = await this.store.applyProviderSnapshot(attempt, snapshot, artifacts, now);
        if (applied.accepted) {
          if (applied.compensation) {
            await this.cancelResolvedStaleAttempt(provider, snapshot, attempt.attemptId);
            await this.store.confirmProviderCancellation(
              attempt.sessionId,
              applied.compensation === 'replacement',
              now,
              {
                attemptId: attempt.attemptId,
                providerAttemptId: snapshot.providerAttemptId,
              },
            );
          }
          healed += 1;
        }

        if (
          reconcileDeletion &&
          attempt.endedAt &&
          attempt.endedAt.getTime() + attempt.retentionHours * 60 * 60 * 1000 <= now.getTime()
        ) {
          await provider.deleteMedia(
            snapshot.providerAttemptId,
            `retention-delete:${attempt.attemptId}`,
          );
          await this.store.recordProviderMediaDeleted(attempt, now);
        }
      } catch (error) {
        this.logger.warn(
          `Capture reconciliation failed for local attempt ${attempt.attemptId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }
    return healed;
  }

  private async resolveKnownSnapshot(attempt: CaptureReconcileAttempt) {
    if (!attempt.providerAttemptId) return null;
    // Current persisted provider is Recall. The registry keeps this boundary
    // explicit when another provider is introduced.
    return this.providers.get('recall')?.getAttempt(attempt.providerAttemptId) ?? null;
  }

  private providerFor(name: string): MeetingCaptureProvider | undefined {
    return this.providers.get(name);
  }

  private async cancelResolvedStaleAttempt(
    provider: MeetingCaptureProvider,
    snapshot: import('../contracts/capture.types').CaptureAttemptSnapshot,
    localAttemptId: string,
  ): Promise<void> {
    if (['DONE', 'FAILED'].includes(snapshot.status)) return;
    const active = [
      'JOINING',
      'WAITING_ROOM',
      'IN_CALL_NOT_RECORDING',
      'RECORDING_PERMISSION_ALLOWED',
      'RECORDING',
    ].includes(snapshot.status);
    const key = `stale-lookup:${localAttemptId}`;
    if (active) await provider.removeFromCall(snapshot.providerAttemptId, key);
    else await provider.cancelScheduled(snapshot.providerAttemptId, key);
  }
}
