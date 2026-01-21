import type { TranscriptionService } from '../transcription';
import type { DrizzleService } from '../database';
import type { CalendarSyncService } from '../calendar/calendar-sync.service';
import type { CalendarNotificationService } from '../calendar/calendar-notification.service';
import type { MeetingAiService } from '../ai';
import type { WebSocketService } from '../websocket/websocket.service';
import { createMeetingProcessorWorkflow } from './workflows/meeting-processor.workflow';
import {
  createCalendarReminderWorkflow,
  createCalendarSyncWorkflow,
} from './workflows/calendar.workflow';
import { createSuggestionNotificationWorkflow } from './workflows/suggestion-notification.workflow';

export interface InngestDependencies {
  transcription: TranscriptionService;
  drizzle: DrizzleService;
  meetingAi?: MeetingAiService;
  calendarSync?: CalendarSyncService;
  calendarNotification?: CalendarNotificationService;
  websocket?: WebSocketService;
}

export function createInngestFunctions(deps: InngestDependencies) {
  const functions: any[] = [createMeetingProcessorWorkflow(deps)];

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
