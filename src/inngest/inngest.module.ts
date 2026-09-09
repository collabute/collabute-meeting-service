import { Module, forwardRef } from '@nestjs/common';
import { InngestService } from './inngest.service';
import { InboxClient } from '../common/clients/inbox.client';
import { MeetingsModule } from '../meetings/meetings.module';
import { TranscriptionModule } from '../transcription/transcription.module';
import { WebSocketModule } from '../websocket/websocket.module';
import { MeetingProcessingOutboxAcknowledger } from './meeting-processing-enqueue';
import {
  MEETING_PROCESSING_OUTBOX,
  MEETING_PROCESSING_WORKER_CONFIG,
  MeetingProcessingOutboxRepository,
  MeetingProcessingOutboxWorker,
  meetingProcessingWorkerConfigFromEnv,
} from './meeting-processing-outbox';

@Module({
  imports: [
    forwardRef(() => MeetingsModule),
    forwardRef(() => TranscriptionModule),
    forwardRef(() => WebSocketModule),
  ],
  providers: [
    InngestService,
    InboxClient,
    MeetingProcessingOutboxAcknowledger,
    MeetingProcessingOutboxRepository,
    MeetingProcessingOutboxWorker,
    { provide: MEETING_PROCESSING_OUTBOX, useExisting: MeetingProcessingOutboxRepository },
    {
      provide: MEETING_PROCESSING_WORKER_CONFIG,
      useFactory: () => meetingProcessingWorkerConfigFromEnv(),
    },
  ],
  exports: [InngestService, InboxClient],
})
export class InngestModule {}
