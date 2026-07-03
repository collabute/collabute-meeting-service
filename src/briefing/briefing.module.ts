import { Module } from '@nestjs/common';
import { AiModule } from '../ai';
import { MeetingBriefingService } from './meeting-briefing.service';

/**
 * Pre-Meeting Briefings (Phase 1). Owns the LLM briefing-generation step.
 * The reminder cron (CalendarModule) consumes MeetingBriefingService.
 */
@Module({
  imports: [AiModule],
  providers: [MeetingBriefingService],
  exports: [MeetingBriefingService],
})
export class BriefingModule {}
