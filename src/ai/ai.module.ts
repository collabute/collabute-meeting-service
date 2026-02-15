import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { MeetingAiService } from './meeting-ai.service';
import { LangfuseService } from './langfuse.service';
import { GatewayMemoryClient } from '../common';

@Module({
  providers: [
    VercelAiService,
    MeetingAiService,
    LangfuseService,
    GatewayMemoryClient,
  ],
  exports: [
    VercelAiService,
    MeetingAiService,
    LangfuseService,
    GatewayMemoryClient,
  ],
})
export class AiModule {}
