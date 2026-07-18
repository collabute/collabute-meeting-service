import { Injectable } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { CronLockService } from '../../scheduled-jobs/cron-lock.service';
import { CaptureSchedulerService } from './capture-scheduler.service';

@Injectable()
export class CaptureDispatchWorker {
  private running = false;

  constructor(
    private readonly scheduler: CaptureSchedulerService,
    private readonly lock: CronLockService,
  ) {}

  @Interval(5_000)
  async dispatchReady(): Promise<number> {
    if (!this.scheduler.isEnabled() || this.running) return 0;
    this.running = true;
    let dispatched = 0;
    try {
      await this.lock.withLock('meeting-capture-session-dispatch', 4, async () => {
        dispatched = await this.scheduler.dispatchDue(100);
      });
      return dispatched;
    } finally {
      this.running = false;
    }
  }
}
