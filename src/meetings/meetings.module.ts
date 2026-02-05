import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { MeetingsService } from './meetings.service';
import { QualityAnalyzerService } from './services/quality-analyzer.service';
import { ShareGeneratorService } from './services/share-generator.service';
import { InngestModule } from '../inngest';
import { TranscriptionModule } from '../transcription';
import { AiModule } from '../ai';
import { WebSocketModule } from '../websocket/websocket.module';

@Module({
  imports: [
    forwardRef(() => InngestModule),
    TranscriptionModule,
    AiModule,
    WebSocketModule,
  ],
  controllers: [MeetingsController],
  providers: [MeetingsService, QualityAnalyzerService, ShareGeneratorService],
  exports: [MeetingsService, QualityAnalyzerService, ShareGeneratorService],
})
export class MeetingsModule {}
