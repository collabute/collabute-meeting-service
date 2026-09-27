import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { ShareLinkController } from './share-link.controller';
import { MeetingsService } from './meetings.service';
import { QualityAnalyzerService } from './services/quality-analyzer.service';
import { MeetingInternalSharesService } from './services/meeting-internal-shares.service';
import { MeetingSearchService } from './services/meeting-search.service';
import { MeetingActionsService } from './services/meeting-actions.service';
import { ActionDispatcherService } from './services/action-dispatcher.service';
import { ParticipantPreviewService } from './services/participant-preview.service';
import { ShareGeneratorService } from './services/share-generator.service';
import { ShareLinkService } from './services/share-link.service';
import { InngestModule } from '../inngest/inngest.module';
import { TranscriptionModule } from '../transcription/transcription.module';
import { AiModule } from '../ai';
import { WebSocketModule } from '../websocket/websocket.module';
import { TaskServiceClient } from '../common/clients/task-service.client';
import { CommunicationServiceClient } from '../common/clients/communication-service.client';
import { InboxClient } from '../common/clients/inbox.client';
import { GatewayScheduleClient } from '../common/clients/gateway-schedule.client';
import { AudioModule } from '../audio/audio.module';
import { MeetingAccessModule } from './meeting-access.module';
import { CaptureModule } from '../capture/capture.module';
import { CalendarModule } from '../calendar';
import { BriefingModule } from '../briefing';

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
  ],
  controllers: [MeetingsController, ShareLinkController],
  providers: [
    MeetingsService,
    MeetingInternalSharesService,
    MeetingSearchService,
    MeetingActionsService,
    ActionDispatcherService,
    ParticipantPreviewService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
    TaskServiceClient,
    CommunicationServiceClient,
    InboxClient,
    GatewayScheduleClient,
  ],
  exports: [
    MeetingsService,
    MeetingAccessModule,
    MeetingInternalSharesService,
    MeetingSearchService,
    QualityAnalyzerService,
    ShareGeneratorService,
    ShareLinkService,
  ],
})
export class MeetingsModule {}
