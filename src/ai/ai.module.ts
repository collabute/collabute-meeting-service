import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { MeetingAiService } from './meeting-ai.service';
import { PosthogAnalyticsService } from './posthog-analytics.service';
import { GatewayMemoryClient } from '../common';

@Module({
  providers: [
    VercelAiService,
    MeetingAiService,
    PosthogAnalyticsService,
    GatewayMemoryClient,
  ],
  exports: [
    VercelAiService,
    MeetingAiService,
    PosthogAnalyticsService,
    GatewayMemoryClient,
  ],
})
export class AiModule {}
