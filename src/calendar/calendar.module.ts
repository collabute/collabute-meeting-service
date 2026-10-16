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
import { CaldavWriteService } from './providers/caldav/caldav-write.service';
import {
  BookingTokenClient,
  CalcomApiClient,
  CalendlyApiClient,
} from './bookings/booking-api.clients';
import { BookingSyncService } from './bookings/booking-sync.service';
import { BookingActionsService } from './bookings/booking-actions.service';
import { BookingWebhookController } from './bookings/booking-webhook.controller';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    AiModule,
    BriefingModule,
    forwardRef(() => WebSocketModule),
  ],
  controllers: [CalendarController, MeetingPrepInternalController, BookingWebhookController],
  providers: [
    CalendarSyncService,
    CalendarNotificationService,
    MeetingPrepService,
    CalendarAvatarService,
    CalendarCaptureOutboxRepository,
    CaldavCredentialsClient,
    CaldavSyncService,
    CaldavWriteService,
    BookingTokenClient,
    CalendlyApiClient,
    CalcomApiClient,
    BookingSyncService,
    BookingActionsService,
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
    CaldavWriteService,
    BookingSyncService,
    BookingActionsService,
  ],
})
export class CalendarModule {}
