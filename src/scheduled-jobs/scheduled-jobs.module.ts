import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database';
import { CalendarModule } from '../calendar/calendar.module';
import { CronLockService } from './cron-lock.service';
import { ScheduledJobsService } from './scheduled-jobs.service';

@Module({
  imports: [DatabaseModule, CalendarModule],
  providers: [CronLockService, ScheduledJobsService],
  exports: [CronLockService],
})
export class ScheduledJobsModule {}
