import { Inject, Injectable, Optional } from '@nestjs/common';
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
    } catch {
      const failedAt = new Date();
      await this.commands.retry(
        claim,
        failedAt,
        new Date(failedAt.getTime() + (options.retryDelayMs ?? 30_000)),
      );
    }
    return true;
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
