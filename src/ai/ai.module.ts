import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { MeetingAiService } from './meeting-ai.service';

@Module({
  providers: [VercelAiService, MeetingAiService],
  exports: [VercelAiService, MeetingAiService],
})
export class AiModule {}
