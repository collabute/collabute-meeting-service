import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { ShareLinkController } from './share-link.controller';
import { MeetingsService } from './meetings.service';
import { QualityAnalyzerService } from './services/quality-analyzer.service';
import { MeetingInternalSharesService } from './services/meeting-internal-shares.service';
import { MeetingSearchService } from './services/meeting-search.service';
import { MeetingActionsService } from './services/meeting-actions.service';
import { MeetingUserNotesService } from './services/meeting-user-notes.service';
import { ActionDispatcherService } from './services/action-dispatcher.service';
import { ParticipantPreviewService } from './services/participant-preview.service';
import { ShareGeneratorService } from './services/share-generator.service';
import { ShareLinkService } from './services/share-link.service';
import { InngestModule } from '../inngest/inngest.module';
import { TranscriptionModule } from '../transcription/transcription.module';
import { AiModule } from '../ai';
import { WebSocketModule } from '../websocket/websocket.module';
import { InboxClient } from '../common/clients/inbox.client';
import { GatewayScheduleClient } from '../common/clients/gateway-schedule.client';
import { AudioModule } from '../audio/audio.module';
import { MeetingAccessModule } from './meeting-access.module';
import { CaptureModule } from '../capture/capture.module';
import { CalendarModule } from '../calendar';
import { BriefingModule } from '../briefing';
import { ActionDetectionModule } from '../action-detection/action-detection.module';

@Module({
  imports: [
    forwardRef(() => InngestModule),
    forwardRef(() => TranscriptionModule),
    AiModule,
    forwardRef(() => WebSocketModule),
    forwardRef(() => AudioModule),
    MeetingAccessModule,
    forwardRef(() => CaptureModule),
    CalendarModule,
    BriefingModule,
    ActionDetectionModule,
  ],
  controllers: [MeetingsController, ShareLinkController],
  providers: [
    MeetingsService,
    MeetingInternalSharesService,
    MeetingSearchService,
    MeetingActionsService,
    MeetingUserNotesService,
    ActionDispatcherService,
    ParticipantPreviewService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
    InboxClient,
    GatewayScheduleClient,
  ],
  exports: [
    MeetingsService,
    MeetingUserNotesService,
    ActionDispatcherService,
    MeetingAccessModule,
    MeetingInternalSharesService,
    MeetingSearchService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
  ],
})
export class MeetingsModule {}
