import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { EvalFailureService } from './evals/eval-failure.service';
import { RunService } from './run.service';
import { AiModule } from '../ai';
import { CalendarModule } from '../calendar';
import { GmailModule } from '../gmail';
import { MeetingsModule } from '../meetings';
import { RedisModule } from '../redis';
import { TranscriptStoreModule } from '../transcript-store';
import { FileProcessingModule } from '../file-processing/file-processing.module';
import {
  CommunicationServiceClient,
  GatewayMemoryClient,
  McpToolBridgeClient,
  TaskServiceClient,
  VercelMcpClient,
} from '../common';

@Module({
  imports: [
    AiModule,
    CalendarModule,
    GmailModule,
    MeetingsModule,
    RedisModule,
    TranscriptStoreModule,
    FileProcessingModule,
  ],
  controllers: [ChatController],
  providers: [
    ChatService,
    EvalFailureService,
    RunService,
    CommunicationServiceClient,
    GatewayMemoryClient,
    McpToolBridgeClient,
    TaskServiceClient,
    VercelMcpClient,
  ],
  exports: [ChatService, EvalFailureService, RunService],
})
export class ChatModule {}
