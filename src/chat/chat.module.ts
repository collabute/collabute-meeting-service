import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { BlockerEscalationInternalController } from './blocker-escalation.internal.controller';
import { ChatService } from './chat.service';
import { HomeChatHistoryService } from './home-chat-history.service';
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
  WebSearchClient,
} from '../common';
import { TaskDestinationService } from '../task-destination';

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
  controllers: [ChatController, BlockerEscalationInternalController],
  providers: [
    ChatService,
    HomeChatHistoryService,
    EvalFailureService,
    RunService,
    CommunicationServiceClient,
    GatewayMemoryClient,
    McpToolBridgeClient,
    TaskServiceClient,
    VercelMcpClient,
    WebSearchClient,
    TaskDestinationService,
  ],
  exports: [ChatService, HomeChatHistoryService, EvalFailureService, RunService],
})
export class ChatModule {}
