import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database';
import { CalendarModule } from '../calendar/calendar.module';
import { ContextGraphModule } from '../context-graph';
import { CronLockService } from './cron-lock.service';
import { ScheduledJobsService } from './scheduled-jobs.service';

@Module({
  imports: [DatabaseModule, CalendarModule, ContextGraphModule],
  providers: [CronLockService, ScheduledJobsService],
  exports: [CronLockService],
})
export class ScheduledJobsModule {}
