import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { MeetingsService } from './meetings.service';
import { QualityAnalyzerService } from './services/quality-analyzer.service';
import { ShareGeneratorService } from './services/share-generator.service';
import { InngestModule } from '../inngest';
import { TranscriptionModule } from '../transcription';
import { AiModule } from '../ai';

@Module({
  imports: [forwardRef(() => InngestModule), TranscriptionModule, AiModule],
  controllers: [MeetingsController],
  providers: [MeetingsService, QualityAnalyzerService, ShareGeneratorService],
  exports: [MeetingsService, QualityAnalyzerService, ShareGeneratorService],
})
export class MeetingsModule {}
