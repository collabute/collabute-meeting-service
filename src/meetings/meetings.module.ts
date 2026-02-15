import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { ShareLinkController } from './share-link.controller';
import { MeetingsService } from './meetings.service';
import { QualityAnalyzerService } from './services/quality-analyzer.service';
import { ShareGeneratorService } from './services/share-generator.service';
import { ShareLinkService } from './services/share-link.service';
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
  controllers: [MeetingsController, ShareLinkController],
  providers: [
    MeetingsService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
  ],
  exports: [
    MeetingsService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
  ],
})
export class MeetingsModule {}
