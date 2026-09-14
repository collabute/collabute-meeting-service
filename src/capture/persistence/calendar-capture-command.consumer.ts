import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { CronLockService } from '../../scheduled-jobs/cron-lock.service';
import { CaptureSchedulerService } from '../scheduler/capture-scheduler.service';
import { CaptureCommandRepository, type ClaimedCaptureCommand } from './capture-command.repository';
import {
  BOT_AUTHORITY_LIFECYCLE,
  type BotAuthorityLifecycle,
} from '../bot-execution/bot-authority-lifecycle.types';

/**
 * Durable post-commit calendar cancellation worker. Feature-off is inert: it
 * does not lease commands until the credentialed scheduler is enabled.
 */
@Injectable()
export class CalendarCaptureCommandConsumer {
  private running = false;
  private readonly logger = new Logger(CalendarCaptureCommandConsumer.name);

  constructor(
    private readonly commands: CaptureCommandRepository,
    private readonly scheduler: CaptureSchedulerService,
    @Optional()
    @Inject(BOT_AUTHORITY_LIFECYCLE)
    private readonly botLifecycle?: BotAuthorityLifecycle,
    @Optional() private readonly lock?: CronLockService,
  ) {}

  @Interval(5_000)
  async dispatchReady(limit = 100): Promise<number> {
    if (!this.scheduler.isEnabled() || this.running) return 0;
    this.running = true;
    let dispatched = 0;
    try {
      const task = async () => {
        while (dispatched < limit && (await this.dispatchOne())) dispatched += 1;
      };
      if (this.lock) await this.lock.withLock('meeting-capture-command-dispatch', 4, task);
      else await task();
      return dispatched;
    } finally {
      this.running = false;
    }
  }

  async dispatchOne(
    options: {
      now?: Date;
      leaseDurationMs?: number;
      retryDelayMs?: number;
    } = {},
  ): Promise<boolean> {
    if (!this.scheduler.isEnabled()) return false;
    const now = options.now ?? new Date();
    const claim = await this.commands.claimNext(now, options.leaseDurationMs ?? 120_000);
    if (!claim) return false;

    try {
      await this.execute(claim, now);
      await this.commands.complete(claim, new Date());
    } catch (error) {
      const failedAt = new Date();
      // Commands are intentionally durable and provider-neutral, so never
      // persist or log an arbitrary error message here. A raw exception can
      // contain provider response data. The original implementation silently
      // retried, which made a failed calendar reservation indistinguishable
      // from a worker that had never run.
      this.logger.error(
        `Calendar capture command failed commandId=${claim.commandId} type=${claim.type} target=${claim.targetKind} reason=${this.failureReason(error)}`,
      );
      await this.commands.retry(
        claim,
        failedAt,
        new Date(failedAt.getTime() + (options.retryDelayMs ?? 30_000)),
      );
    }
    return true;
  }

  private failureReason(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    const knownReasons: Record<string, string> = {
      'Calendar BOT execution reservation is unavailable': 'BOT_RESERVATION_UNAVAILABLE',
      'BOT execution rollout is disabled': 'BOT_EXECUTION_DISABLED',
      'Calendar automation is not selected by trusted policy': 'CALENDAR_POLICY_REJECTED',
      'BOT execution is not enabled by trusted policy': 'BOT_POLICY_REJECTED',
      'BOT authority encryption is not configured': 'BOT_AUTHORITY_NOT_CONFIGURED',
      'BOT execution session is stale': 'BOT_SESSION_STALE',
      'BOT execution occurrence is stale': 'BOT_OCCURRENCE_STALE',
      'Calendar automation target is missing': 'CALENDAR_TARGET_MISSING',
      'Calendar automation session is stale': 'CALENDAR_SESSION_STALE',
      'Calendar automation policy is no longer enabled': 'CALENDAR_POLICY_STALE',
      'Calendar automation consent is no longer current': 'CALENDAR_CONSENT_STALE',
      'Calendar automation disclosure is no longer current': 'CALENDAR_DISCLOSURE_STALE',
      'Capture command reason code is invalid': 'COMMAND_REASON_INVALID',
    };
    if (knownReasons[message]) return knownReasons[message];

    // Database and infrastructure errors may carry SQL or provider payloads.
    // Keep the log safe but distinguish their class for production triage.
    const code =
      error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : null;
    return code ? `UNCLASSIFIED_CODE_${code.replace(/[^A-Z0-9_]/gi, '_')}` : 'UNCLASSIFIED';
  }

  private async execute(command: ClaimedCaptureCommand, now: Date): Promise<void> {
    if (command.type === 'PLAN' && command.targetKind === 'CALENDAR') {
      const event = await this.commands.loadCalendarPlan(command);
      if (!event) return;
      await this.scheduler.onCalendarEventChanged(event);
      return;
    }
    if (command.type === 'PLAN' && command.targetKind === 'MANUAL') {
      const session = await this.commands.loadManualSession(command);
      if (!session) throw new Error('Manual capture session is missing');
      await this.scheduler.dispatchSession(session.id);
      return;
    }
    if (command.type === 'CANCEL' && command.targetKind === 'CALENDAR') {
      if (!command.calendarEventId) throw new Error('Calendar cancellation target is missing');
      const version = Number(command.requestPayload.materialChangeVersion);
      if (!Number.isInteger(version)) throw new Error('Calendar cancellation version is invalid');
      await this.scheduler.cancelCalendarEvent(
        command.organizationId,
        command.calendarEventId,
        version,
      );
      return;
    }
    if (command.targetKind !== 'SESSION' || !command.sessionId) {
      throw new Error('Capture session command target is missing');
    }
    if (command.type === 'CANCEL') {
      await this.scheduler.cancelSession(command.organizationId, command.sessionId);
      return;
    }
    if (command.type === 'RETRY' || command.type === 'REJOIN') {
      if (command.botExecutionKind === 'BOT_EXECUTION') {
        if (!this.botLifecycle) throw new Error('BOT authority lifecycle is unavailable');
        await this.botLifecycle.run(command, now, () =>
          this.scheduler.retrySession(command.organizationId, command.sessionId!, true, {
            authorityId: command.botAuthorityId!,
            occurrenceId: command.occurrenceId!,
            generation: command.expectedOwnershipGeneration!,
          }),
        );
        return;
      }
      await this.scheduler.retrySession(
        command.organizationId,
        command.sessionId,
        command.type === 'REJOIN',
      );
      return;
    }
    throw new Error('Unsupported production capture command');
  }
}
