import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { MeetingAiService } from './meeting-ai.service';
import { PosthogAnalyticsService } from './posthog-analytics.service';
import { PosthogLogsService } from './posthog-logs.service';
import { GatewayMemoryClient } from '../common';
import { OrganizationTranscriptionPolicyModule } from '../transcription/organization-transcription-policy.module';

@Module({
  imports: [OrganizationTranscriptionPolicyModule],
  providers: [
    VercelAiService,
    MeetingAiService,
    PosthogAnalyticsService,
    PosthogLogsService,
    GatewayMemoryClient,
  ],
  exports: [
    VercelAiService,
    MeetingAiService,
    PosthogAnalyticsService,
    PosthogLogsService,
    GatewayMemoryClient,
  ],
})
export class AiModule {}
