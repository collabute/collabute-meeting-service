import type { TranscriptionService } from '../transcription';
import type { DrizzleService } from '../database';
import type { CalendarSyncService } from '../calendar/calendar-sync.service';
import type { CalendarNotificationService } from '../calendar/calendar-notification.service';
import type { MeetingAiService, PosthogAnalyticsService } from '../ai';
import type { WebSocketService } from '../websocket/websocket.service';
import type { ContextGraphPublisherService, DecisionExtractorService } from '../context-graph';
import type { ActionDetectorService } from '../context-graph/action-detector.service';
import type { QualityAnalyzerService } from '../meetings/services/quality-analyzer.service';
import type { ShareGeneratorService } from '../meetings/services/share-generator.service';
import type { MeetingSearchService } from '../meetings/services/meeting-search.service';
import type { InboxClient } from '../common/clients/inbox.client';
import type { GatewayScheduleClient } from '../common/clients/gateway-schedule.client';
import type { CommunicationServiceClient } from '../common/clients/communication-service.client';
import type { ScheduleAgentRunner } from '../chat/schedule-agent-runner.service';
import type { ChatService } from '../chat/chat.service';
import type { VoiceTurnService } from '../chat/voice-turn.service';
import type { AgentJobsStore } from '../agent-jobs/agent-jobs.store';
import type { AgentJobRunner } from '../agent-jobs/agent-job-runner.service';
import type { AgentSandboxService } from '../agent-sandbox/agent-sandbox.service';
import { createMeetingProcessorWorkflow } from './workflows/meeting-processor.workflow';
import { createCalendarSyncWorkflow } from './workflows/calendar.workflow';
import { createSuggestionNotificationWorkflow } from './workflows/suggestion-notification.workflow';
import { createScheduleRunWorkflow } from './workflows/schedule.workflow';
import { createAgentJobWorkflow } from './workflows/agent-job.workflow';
import { createCloudBrowserSweepWorkflow } from './workflows/cloud-browser-sweep.workflow';

export interface InngestDependencies {
  transcription: TranscriptionService;
  drizzle: DrizzleService;
  meetingAi?: MeetingAiService;
  analytics?: PosthogAnalyticsService;
  calendarSync?: CalendarSyncService;
  calendarNotification?: CalendarNotificationService;
  websocket?: WebSocketService;
  contextGraphPublisher?: ContextGraphPublisherService;
  decisionExtractor?: DecisionExtractorService;
  qualityAnalyzer?: QualityAnalyzerService;
  shareGenerator?: ShareGeneratorService;
  meetingSearch?: MeetingSearchService;
  inboxClient?: InboxClient;
  actionDetector?: ActionDetectorService;
  scheduleClient?: GatewayScheduleClient;
  scheduleAgentRunner?: ScheduleAgentRunner;
  commsClient?: CommunicationServiceClient;
  agentJobs?: {
    store: AgentJobsStore;
    runner: AgentJobRunner;
    chat: ChatService;
    voice: VoiceTurnService;
    sandbox?: AgentSandboxService;
  };
}

export function createInngestFunctions(deps: InngestDependencies) {
  const functions: ReturnType<
    | typeof createMeetingProcessorWorkflow
    | typeof createCalendarSyncWorkflow
    | typeof createSuggestionNotificationWorkflow
    | typeof createScheduleRunWorkflow
    | typeof createAgentJobWorkflow
    | typeof createCloudBrowserSweepWorkflow
  >[] = [createMeetingProcessorWorkflow(deps)];

  // Add calendar workflows if dependencies are provided
  if (deps.calendarSync && deps.calendarNotification) {
    functions.push(
      createCalendarSyncWorkflow({
        calendarSync: deps.calendarSync,
        calendarNotification: deps.calendarNotification,
      }),
    );
  }

  // Add suggestion notification workflow if WebSocket is available
  if (deps.websocket) {
    functions.push(
      createSuggestionNotificationWorkflow({
        websocket: deps.websocket,
      }),
    );
  }

  if (deps.scheduleClient && deps.scheduleAgentRunner) {
    functions.push(
      createScheduleRunWorkflow({
        scheduleClient: deps.scheduleClient,
        agentRunner: deps.scheduleAgentRunner,
        inboxClient: deps.inboxClient,
        websocket: deps.websocket,
        commsClient: deps.commsClient,
      }),
    );
  }

  if (deps.agentJobs) {
    functions.push(
      createAgentJobWorkflow({
        ...deps.agentJobs,
        inboxClient: deps.inboxClient,
        websocket: deps.websocket,
      }),
    );
    if (deps.agentJobs.sandbox) {
      functions.push(createCloudBrowserSweepWorkflow({ sandbox: deps.agentJobs.sandbox }));
    }
  }

  return functions;
}
