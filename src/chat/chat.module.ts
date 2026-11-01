import { Module, forwardRef } from '@nestjs/common';
import { ChatController } from './chat.controller';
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
  VercelMcpClient,
  WebSearchClient,
} from '../common';
import { AgentJobsStore } from '../agent-jobs/agent-jobs.store';
import { MacAgentJobsService } from '../agent-jobs/mac-agent-jobs.service';
import { AgentSandboxService } from '../agent-sandbox/agent-sandbox.service';
import { BoatClient } from '../agent-sandbox/boat.client';
import { InboxClient } from '../common/clients/inbox.client';
import { WebSocketModule } from '../websocket/websocket.module';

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
    // notifyUser pushes the inbox item it creates to the desktop.
    forwardRef(() => WebSocketModule),
  ],
  controllers: [ChatController, ChatArtifactsInternalController],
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
    VercelMcpClient,
    WebSearchClient,
    AgentJobsStore,
    MacAgentJobsService,
    BoatClient,
    AgentSandboxService,
    InboxClient,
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
