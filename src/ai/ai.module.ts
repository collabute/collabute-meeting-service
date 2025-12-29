import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';

@Module({
  providers: [VercelAiService],
  exports: [VercelAiService],
})
export class AiModule {}
