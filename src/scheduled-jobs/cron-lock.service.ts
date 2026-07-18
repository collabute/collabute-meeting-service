import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

/**
 * Per-job Redis try-lock so in-process cron ticks fire on exactly one replica.
 *
 * The lock TTL should be slightly shorter than the job's tick interval so the
 * next tick can always acquire it; the lock is never explicitly released.
 * When Redis is unavailable the tick runs unguarded (single-replica
 * assumption) rather than silently never running.
 */
@Injectable()
export class CronLockService {
  private readonly logger = new Logger(CronLockService.name);

  constructor(private readonly redis: RedisService) {}

  async withLock(jobName: string, ttlSeconds: number, fn: () => Promise<void>): Promise<void> {
    const key = `cron-lock:${jobName}`;

    if (this.redis.isAvailable()) {
      let acquired: boolean;
      try {
        acquired = await this.redis.setIfNotExists(key, String(process.pid), ttlSeconds);
      } catch (error) {
        this.logger.warn(`Lock acquire failed for ${jobName}; running unguarded`, error);
        acquired = true;
      }
      if (!acquired) {
        this.logger.debug(`Skipping ${jobName}: lock held by another replica`);
        return;
      }
    }

    try {
      await fn();
    } catch (error) {
      // A failed tick must never take down the scheduler; the next tick retries.
      this.logger.error(`Scheduled job ${jobName} failed`, error);
    }
  }
}
