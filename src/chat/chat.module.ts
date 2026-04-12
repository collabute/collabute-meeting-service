import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { AiModule } from '../ai';
import { CalendarModule } from '../calendar';
import { GmailModule } from '../gmail';
import { MeetingsModule } from '../meetings';
import { RedisModule } from '../redis';
import { FileProcessingModule } from '../file-processing/file-processing.module';
import {
  CommunicationServiceClient,
  GatewayMemoryClient,
  TaskServiceClient,
  VercelMcpClient,
} from '../common';

@Module({
  imports: [AiModule, CalendarModule, GmailModule, MeetingsModule, RedisModule, FileProcessingModule],
  controllers: [ChatController],
  providers: [
    ChatService,
    CommunicationServiceClient,
    GatewayMemoryClient,
    TaskServiceClient,
    VercelMcpClient,
  ],
  exports: [ChatService],
})
export class ChatModule {}
