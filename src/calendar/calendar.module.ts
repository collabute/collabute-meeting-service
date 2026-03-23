import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai';
import { DatabaseModule } from '../database';
import { WebSocketModule } from '../websocket/websocket.module';
import { CalendarController } from './calendar.controller';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { CalendarAvatarService } from './calendar-avatar.service';
import { GatewayMemoryClient, InboxClient } from '../common';

@Module({
  imports: [ConfigModule, DatabaseModule, AiModule, forwardRef(() => WebSocketModule)],
  controllers: [CalendarController],
  providers: [
    CalendarSyncService,
    CalendarNotificationService,
    CalendarAvatarService,
    GatewayMemoryClient,
    InboxClient,
  ],
  exports: [CalendarSyncService, CalendarNotificationService],
})
export class CalendarModule {}
