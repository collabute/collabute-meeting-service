import { Module } from '@nestjs/common';
import { AiModule } from '../ai';
import { GatewayMemoryClient, ParticipantContextClient } from '../common';
import { MeetingBriefingService } from './meeting-briefing.service';
import { MeetingPrepFactsService } from './meeting-prep-facts.service';
import { MeetingPrepReportService } from './meeting-prep-report.service';

@Module({
  imports: [AiModule],
  providers: [
    MeetingBriefingService,
    MeetingPrepFactsService,
    MeetingPrepReportService,
    GatewayMemoryClient,
    ParticipantContextClient,
  ],
  exports: [MeetingBriefingService, MeetingPrepFactsService, MeetingPrepReportService],
})
export class BriefingModule {}
