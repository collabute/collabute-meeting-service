import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { MeetingAiService } from './meeting-ai.service';
import { LangfuseService } from './langfuse.service';

@Module({
  providers: [VercelAiService, MeetingAiService, LangfuseService],
  exports: [VercelAiService, MeetingAiService, LangfuseService],
})
export class AiModule {}
