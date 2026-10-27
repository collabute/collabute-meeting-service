import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { BlockerEscalationInternalController } from './blocker-escalation.internal.controller';
import { ChatService } from './chat.service';
import { ScheduleAgentRunner } from './schedule-agent-runner.service';
import { VoiceTurnService } from './voice-turn.service';
import { HomeChatHistoryService } from './home-chat-history.service';
import { EvalFailureService } from './evals/eval-failure.service';
import { RunService } from './run.service';
import { ClientToolsModule } from './client-tools/client-tools.module';
import { BrowserProfileService } from './client-tools/browser-profile.service';
import { ArtifactStorageService } from './artifacts/artifact-storage.service';
import { ArtifactGenerationService } from './artifacts/artifact-generation.service';
import { ChatArtifactsService } from './artifacts/chat-artifacts.service';
import { ChatArtifactsInternalController } from './artifacts/chat-artifacts.internal.controller';
import { AiModule } from '../ai';
import { BriefingModule } from '../briefing';
import { CalendarModule } from '../calendar';
import { GmailModule } from '../gmail';
import { MeetingsModule } from '../meetings';
import { RedisModule } from '../redis';
import { TranscriptStoreModule } from '../transcript-store';
import { FileProcessingModule } from '../file-processing/file-processing.module';
import {
  CommunicationServiceClient,
  GatewayMemoryClient,
  GatewayScheduleClient,
  McpToolBridgeClient,
  TaskServiceClient,
  VercelMcpClient,
  WebSearchClient,
} from '../common';
import { TaskDestinationService } from '../task-destination';
import { AgentJobsStore } from '../agent-jobs/agent-jobs.store';
import { MacAgentJobsService } from '../agent-jobs/mac-agent-jobs.service';
import { AgentSandboxService } from '../agent-sandbox/agent-sandbox.service';
import { BoatClient } from '../agent-sandbox/boat.client';

@Module({
  imports: [
    AiModule,
    BriefingModule,
    CalendarModule,
    GmailModule,
    MeetingsModule,
    RedisModule,
    TranscriptStoreModule,
    FileProcessingModule,
    ClientToolsModule,
  ],
  controllers: [
    ChatController,
    BlockerEscalationInternalController,
    ChatArtifactsInternalController,
  ],
  providers: [
    ChatService,
    ScheduleAgentRunner,
    VoiceTurnService,
    HomeChatHistoryService,
    EvalFailureService,
    RunService,
    BrowserProfileService,
    ArtifactStorageService,
    ArtifactGenerationService,
    ChatArtifactsService,
    CommunicationServiceClient,
    GatewayMemoryClient,
    GatewayScheduleClient,
    McpToolBridgeClient,
    TaskServiceClient,
    VercelMcpClient,
    WebSearchClient,
    TaskDestinationService,
    AgentJobsStore,
    MacAgentJobsService,
    BoatClient,
    AgentSandboxService,
  ],
  exports: [
    ChatService,
    VoiceTurnService,
    AgentJobsStore,
    MacAgentJobsService,
    AgentSandboxService,
    ScheduleAgentRunner,
    GatewayScheduleClient,
    HomeChatHistoryService,
    EvalFailureService,
    RunService,
  ],
})
export class ChatModule {}
