import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  CALENDAR_BOT_EXECUTION_RESERVATION,
  type CalendarBotExecutionReserver,
} from '../bot-execution/bot-execution.types';
import { RecallProviderError } from '../provider/recall/recall-http-adapter';
import { calendarCaptureIdempotencyKey, evaluateCalendarCapture } from './capture-eligibility';
import type {
  CaptureAuthorizationResolver,
  CaptureCalendarEvent,
  CaptureProviderRegistry,
  CaptureSchedulerConfig,
  CaptureSchedulerStore,
  PlanCalendarCaptureResult,
  BotDispatchFence,
} from './capture-scheduler.types';
import {
  CAPTURE_AUTHORIZATION_RESOLVER,
  CAPTURE_CLOCK,
  CAPTURE_PROVIDER,
  CAPTURE_SCHEDULER_CONFIG,
  CAPTURE_SCHEDULER_STORE,
} from './capture-scheduler.types';

export type CaptureClock = () => Date;

@Injectable()
export class DenyCaptureAuthorizationResolver implements CaptureAuthorizationResolver {
  resolve(): Promise<null> {
    return Promise.resolve(null);
  }
}

@Injectable()
export class CaptureSchedulerService {
  constructor(
    @Inject(CAPTURE_SCHEDULER_STORE) private readonly store: CaptureSchedulerStore,
    @Inject(CAPTURE_AUTHORIZATION_RESOLVER)
    private readonly authorization: CaptureAuthorizationResolver,
    @Inject(CAPTURE_PROVIDER) private readonly providers: CaptureProviderRegistry,
    @Inject(CAPTURE_SCHEDULER_CONFIG) private readonly config: CaptureSchedulerConfig,
    @Inject(CAPTURE_CLOCK) private readonly clock: CaptureClock = () => new Date(),
    @Optional()
    @Inject(CALENDAR_BOT_EXECUTION_RESERVATION)
    private readonly calendarBotExecution?: CalendarBotExecutionReserver,
  ) {}

  /** Called after a committed calendar upsert. Duplicate notifications are safe. */
  async onCalendarEventChanged(event: CaptureCalendarEvent): Promise<PlanCalendarCaptureResult> {
    if (!this.config.enabled) return { status: 'disabled' };
    const now = this.clock();
    const auth = await this.authorization.resolve(event);
    const evaluation = evaluateCalendarCapture(event, auth, this.config, now);
    if (!evaluation.eligible || !auth) {
      const cancellation = await this.store.cancelForCalendarEvent(
        event.organizationId,
        event.id,
        event.materialChangeVersion,
        now,
      );
      await this.cancelProviderAttempt(cancellation.providerAttemptId, cancellation.active);
      if (cancellation.sessionId && cancellation.providerAttemptId) {
        await this.store.confirmProviderCancellation(cancellation.sessionId, false, this.clock());
      }
      return cancellation.sessionId
        ? { status: 'cancelled', sessionId: cancellation.sessionId }
        : { status: 'ineligible', reason: evaluation.reason ?? 'ineligible' };
    }

    const result = await this.store.planSession({
      organizationId: event.organizationId,
      calendarEventId: event.id,
      userId: event.userId,
      meetingUrl: evaluation.eligible.canonicalMeetingUrl,
      platform: evaluation.eligible.platform,
      scheduledJoinAt: evaluation.eligible.scheduledJoinAt,
      eventStartTime: event.startTime,
      eventEndTime: event.endTime,
      materialChangeVersion: event.materialChangeVersion,
      provider: auth.provider,
      botDisplayName: auth.botDisplayName,
      captureVideo: auth.captureVideo,
      retentionHours: auth.retentionHours,
      policyId: auth.policyId,
      policyScope: auth.policyScope,
      policyVersion: auth.policyVersion,
      consentReceiptId: auth.consentReceiptId,
      policyMode: auth.policyMode,
      consentVersion: auth.consentVersion,
      consentDisclosureSha256: auth.consentDisclosureSha256,
      consentOccurredAt: auth.consentOccurredAt,
    });
    if (!this.calendarBotExecution) {
      throw new Error('Calendar BOT execution reservation is unavailable');
    }
    await this.calendarBotExecution.reserveCalendar({
      organizationId: event.organizationId,
      userId: event.userId,
      sessionId: result.sessionId,
      calendarEventId: event.id,
      materialChangeVersion: event.materialChangeVersion,
    });
    if (result.replacementPending) {
      await this.cancelProviderAttempt(
        result.replacedProviderAttemptId,
        result.replacedAttemptWasActive ?? false,
      );
      await this.store.confirmProviderCancellation(result.sessionId, true, this.clock());
    }
    return { status: 'planned', sessionId: result.sessionId, action: result.action };
  }

  /** Called with the durable local id before a provider request is made. */
  async dispatchSession(sessionId: string, bot?: BotDispatchFence): Promise<boolean> {
    // Provider capture is always BOT capture.  A periodic worker, a legacy
    // command, or a direct service call must never create a bot without the
    // authority + occurrence + generation fence minted by BOT_EXECUTION.
    // Desktop local-system-audio capture does not use this scheduler.
    if (!this.config.enabled || !this.isValidBotFence(bot)) return false;
    const now = this.clock();
    const claim = await this.store.claimDueSession(sessionId, now, bot);
    if (!claim) return false;
    const provider = this.providers.get(claim.provider);
    if (!provider) {
      await this.store.markDispatchFailed(claim, 'capture_provider_unavailable', now);
      return false;
    }

    const input = {
      meetingUrl: claim.meetingUrl,
      platform: claim.platform,
      botName: claim.botDisplayName,
      metadata: {
        local_capture_id: claim.attemptId,
        session_id: claim.sessionId,
        organization_id: claim.organizationId,
        ...(claim.botFence
          ? {
              capture_mode: 'BOT',
              capture_occurrence_id: claim.botFence.occurrenceId,
              capture_ownership_generation: String(claim.botFence.generation),
            }
          : {}),
      },
      retentionHours: claim.retentionHours,
      idempotencyKey: claim.attemptIdempotencyKey,
      captureVideo: claim.captureVideo,
    };
    const leadSeconds = (claim.scheduledJoinAt.getTime() - now.getTime()) / 1000;

    try {
      const snapshot =
        leadSeconds >= this.config.scheduledMinimumLeadSeconds
          ? await provider.createScheduled({
              ...input,
              joinAt: claim.scheduledJoinAt.toISOString(),
            })
          : await provider.createAdHoc(input);
      const accepted = await this.store.completeDispatch(claim, snapshot, this.clock());
      if (!accepted) {
        await this.compensateStaleCreate(provider, snapshot, claim.attemptId);
        await this.store.releaseStaleDispatch(claim, this.clock());
        return false;
      }
      return true;
    } catch (error) {
      if (this.isAmbiguousCreate(error)) {
        await this.store.markDispatchAmbiguous(
          claim,
          'provider_create_outcome_unknown',
          this.clock(),
        );
      } else {
        await this.store.markDispatchFailed(claim, this.safeFailure(error), this.clock());
      }
      return false;
    }
  }

  async dispatchDue(limit = 100): Promise<number> {
    void limit;
    // There is intentionally no generic due-session executor: selecting a
    // REQUESTED row loses the BOT_EXECUTION authority fence. Calendar sessions
    // may be planned for UX/reconciliation, but stay non-dispatchable until a
    // trusted authority-backed command exists.
    return 0;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  async cancelCalendarEvent(
    organizationId: string,
    calendarEventId: string,
    materialChangeVersion: number,
  ): Promise<PlanCalendarCaptureResult> {
    if (!this.config.enabled) return { status: 'disabled' };
    const cancellation = await this.store.cancelForCalendarEvent(
      organizationId,
      calendarEventId,
      materialChangeVersion,
      this.clock(),
    );
    await this.cancelProviderAttempt(cancellation.providerAttemptId, cancellation.active);
    if (cancellation.sessionId && cancellation.providerAttemptId) {
      await this.store.confirmProviderCancellation(cancellation.sessionId, false, this.clock());
    }
    return {
      status: 'cancelled',
      ...(cancellation.sessionId ? { sessionId: cancellation.sessionId } : {}),
    };
  }

  async cancelSession(organizationId: string, sessionId: string): Promise<boolean> {
    if (!this.config.enabled) return false;
    const cancellation = await this.store.cancelForSession(organizationId, sessionId, this.clock());
    await this.cancelProviderAttempt(cancellation.providerAttemptId, cancellation.active);
    if (cancellation.providerAttemptId) {
      await this.store.confirmProviderCancellation(sessionId, false, this.clock());
    }
    return true;
  }

  async retrySession(
    organizationId: string,
    sessionId: string,
    rejoin = false,
    bot?: BotDispatchFence,
  ): Promise<boolean> {
    if (!this.config.enabled) return false;
    const prepared = await this.store.prepareRetry(organizationId, sessionId, this.clock(), rejoin);
    if (!prepared) return false;
    if (rejoin) {
      await this.cancelProviderAttempt(prepared.providerAttemptId, prepared.active);
    }
    return this.dispatchSession(sessionId, bot);
  }

  private async cancelProviderAttempt(
    providerAttemptId: string | undefined,
    active: boolean,
  ): Promise<void> {
    if (!providerAttemptId) return;
    // Store currently persists Recall attempts; provider-specific routing is deferred
    // to the registry when additional vendors are introduced.
    const provider = this.providers.get('recall');
    if (!provider) throw new Error('capture_provider_unavailable');
    const key = `cancel:${providerAttemptId}`;
    if (active) await provider.removeFromCall(providerAttemptId, key);
    else await provider.cancelScheduled(providerAttemptId, key);
  }

  private async compensateStaleCreate(
    provider: CaptureProviderRegistry extends ReadonlyMap<string, infer P> ? P : never,
    snapshot: import('../contracts/capture.types').CaptureAttemptSnapshot,
    localAttemptId: string,
  ): Promise<void> {
    const key = `stale-create:${localAttemptId}`;
    const active = [
      'JOINING',
      'WAITING_ROOM',
      'IN_CALL_NOT_RECORDING',
      'RECORDING_PERMISSION_ALLOWED',
      'RECORDING',
    ].includes(snapshot.status);
    if (active) await provider.removeFromCall(snapshot.providerAttemptId, key);
    else await provider.cancelScheduled(snapshot.providerAttemptId, key);
  }

  private isAmbiguousCreate(error: unknown): boolean {
    return (
      error instanceof RecallProviderError &&
      error.retryable &&
      (error.status === undefined || [502, 503, 504].includes(error.status))
    );
  }

  private safeFailure(error: unknown): string {
    if (error instanceof RecallProviderError) return `provider_${error.status ?? 'failure'}`;
    return 'capture_dispatch_failed';
  }

  private isValidBotFence(bot: BotDispatchFence | undefined): bot is BotDispatchFence {
    return Boolean(
      bot &&
      bot.authorityId.trim() &&
      bot.occurrenceId.trim() &&
      Number.isSafeInteger(bot.generation) &&
      bot.generation > 0,
    );
  }
}

export function calendarEventDedupeKey(event: CaptureCalendarEvent): string {
  return calendarCaptureIdempotencyKey(event);
}
