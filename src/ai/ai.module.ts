import { Module } from '@nestjs/common';
import { OpenRouterService } from './openrouter.service';
import { MeetingAiService } from './meeting-ai.service';
import { PosthogAnalyticsService } from './posthog-analytics.service';
import { PosthogLogsService } from './posthog-logs.service';
import { GatewayMemoryClient } from '../common';

@Module({
  providers: [
    OpenRouterService,
    MeetingAiService,
    PosthogAnalyticsService,
    PosthogLogsService,
    GatewayMemoryClient,
  ],
  exports: [
    OpenRouterService,
    MeetingAiService,
    PosthogAnalyticsService,
    PosthogLogsService,
    GatewayMemoryClient,
  ],
})
export class AiModule {}
