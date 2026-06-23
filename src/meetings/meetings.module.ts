import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { ShareLinkController } from './share-link.controller';
import { MeetingsService } from './meetings.service';
import { QualityAnalyzerService } from './services/quality-analyzer.service';
import { MeetingAccessService } from './services/meeting-access.service';
import { MeetingInternalSharesService } from './services/meeting-internal-shares.service';
import { MeetingSearchService } from './services/meeting-search.service';
import { MeetingActionsService } from './services/meeting-actions.service';
import { ParticipantPreviewService } from './services/participant-preview.service';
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
    forwardRef(() => WebSocketModule),
  ],
  controllers: [MeetingsController, ShareLinkController],
  providers: [
    MeetingsService,
    MeetingAccessService,
    MeetingInternalSharesService,
    MeetingSearchService,
    MeetingActionsService,
    ParticipantPreviewService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
  ],
  exports: [
    MeetingsService,
    MeetingAccessService,
    MeetingInternalSharesService,
    MeetingSearchService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
  ],
})
export class MeetingsModule {}
