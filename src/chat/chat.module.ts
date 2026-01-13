import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { AiModule } from '../ai';
import { CalendarModule } from '../calendar';
import { MeetingsModule } from '../meetings';
import { RedisModule } from '../redis';

@Module({
  imports: [AiModule, CalendarModule, MeetingsModule, RedisModule],
  controllers: [ChatController],
  providers: [ChatService],
  exports: [ChatService],
})
export class ChatModule {}
