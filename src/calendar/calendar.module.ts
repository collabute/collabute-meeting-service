import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai';
import { DatabaseModule } from '../database';
import { WebSocketModule } from '../websocket/websocket.module';
import { CalendarController } from './calendar.controller';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { CalendarAvatarService } from './calendar-avatar.service';
import { MeetingPrepService } from './meeting-prep.service';
import { MeetingPrepInternalController } from './meeting-prep.internal.controller';
import {
  GatewayMemoryClient,
  InboxClient,
  ParticipantContextClient,
  CommunicationServiceClient,
} from '../common';
import { BriefingModule } from '../briefing';
import { CalendarCaptureOutboxRepository } from '../capture/persistence/calendar-capture-outbox.repository';
import { CaldavCredentialsClient } from './providers/caldav/caldav-credentials.client';
import { CaldavSyncService } from './providers/caldav/caldav-sync.service';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    AiModule,
    BriefingModule,
    forwardRef(() => WebSocketModule),
  ],
  controllers: [CalendarController, MeetingPrepInternalController],
  providers: [
    CalendarSyncService,
    CalendarNotificationService,
    MeetingPrepService,
    CalendarAvatarService,
    CalendarCaptureOutboxRepository,
    CaldavCredentialsClient,
    CaldavSyncService,
    GatewayMemoryClient,
    InboxClient,
    ParticipantContextClient,
    CommunicationServiceClient,
  ],
  exports: [
    CalendarSyncService,
    CalendarNotificationService,
    CalendarCaptureOutboxRepository,
    CaldavSyncService,
  ],
})
export class CalendarModule {}
