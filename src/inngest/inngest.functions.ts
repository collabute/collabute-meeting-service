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
import type { ShareLinkService } from '../meetings/services/share-link.service';
import type { MeetingSearchService } from '../meetings/services/meeting-search.service';
import type { InboxClient } from '../common/clients/inbox.client';
import { createMeetingProcessorWorkflow } from './workflows/meeting-processor.workflow';
import {
  createCalendarReminderWorkflow,
  createCalendarSyncWorkflow,
} from './workflows/calendar.workflow';
import { createSuggestionNotificationWorkflow } from './workflows/suggestion-notification.workflow';
import { createLiveActionDetectionWorkflow } from './workflows/live-action-detection.workflow';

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
  shareLink?: ShareLinkService;
  meetingSearch?: MeetingSearchService;
  inboxClient?: InboxClient;
  actionDetector?: ActionDetectorService;
}

export function createInngestFunctions(deps: InngestDependencies) {
  const functions: ReturnType<
    | typeof createMeetingProcessorWorkflow
    | typeof createCalendarReminderWorkflow
    | typeof createCalendarSyncWorkflow
    | typeof createSuggestionNotificationWorkflow
    | typeof createLiveActionDetectionWorkflow
  >[] = [createMeetingProcessorWorkflow(deps), createLiveActionDetectionWorkflow(deps)];

  // Add calendar workflows if dependencies are provided
  if (deps.calendarSync && deps.calendarNotification) {
    functions.push(
      createCalendarReminderWorkflow({
        calendarSync: deps.calendarSync,
        calendarNotification: deps.calendarNotification,
      }),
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

  return functions;
}
