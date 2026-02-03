import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../database';
import { WebSocketModule } from '../websocket/websocket.module';
import { CalendarController } from './calendar.controller';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { GatewayMemoryClient } from '../common';

@Module({
  imports: [ConfigModule, DatabaseModule, forwardRef(() => WebSocketModule)],
  controllers: [CalendarController],
  providers: [
    CalendarSyncService,
    CalendarNotificationService,
    GatewayMemoryClient,
  ],
  exports: [CalendarSyncService, CalendarNotificationService],
})
export class CalendarModule {}
