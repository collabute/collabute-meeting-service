import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { ActionDetectorService } from './action-detector.service';

@Module({
  imports: [AiModule],
  providers: [ActionDetectorService],
  exports: [ActionDetectorService],
})
export class ActionDetectionModule {}
