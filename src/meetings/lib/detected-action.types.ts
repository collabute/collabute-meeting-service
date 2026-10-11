import { z } from 'zod';

export type DetectedActionIntent =
  | 'COMMITMENT'
  | 'DECISION'
  | 'OPEN_QUESTION'
  | 'FOLLOW_UP'
  | 'REFERENCE'
  | 'SCHEDULE';
export type DetectedActionRouting = 'DIRECT' | 'CHAT';
export type DetectedActionKind =
  | 'CREATE_TASK'
  | 'LOG_DECISION'
  | 'SAVE_NOTE'
  | 'SEND_MESSAGE'
  | 'ASK_AI'
  | 'CREATE_CALENDAR_EVENT'
  | 'CREATE_SCHEDULE';
/** DISPATCHING: claimed by a dispatch that is running now. */
export type DetectedActionStatus =
  | 'PENDING'
  | 'APPROVED'
  | 'DISMISSED'
  | 'DISPATCHING'
  | 'EXECUTED';

export interface DetectedActionSpan {
  segmentId: string | null;
  startTime: number | null;
  endTime: number | null;
  quote: string;
}
export interface DetectedActionProposal {
  kind: DetectedActionKind;
  title: string;
  body?: string | null;
  destination?: string | null;
  providerType?: 'LINEAR' | 'JIRA' | 'ASANA' | 'MONDAY' | null;
  assigneeName?: string | null;
  assigneeExternalId?: string | null;
  dueDate?: string | null;
  channel?: string | null;
  recipientName?: string | null;
  runAt?: string | null;
  endTime?: string | null;
  rrule?: string | null;
  scheduleKind?: 'ONE_SHOT' | 'RECURRING' | null;
  attendees?: string[] | null;
}
export interface DetectedAction {
  id: string;
  meetingId: string;
  intent: DetectedActionIntent;
  confidence: number;
  routing: DetectedActionRouting;
  status: DetectedActionStatus;
  span: DetectedActionSpan;
  overviewRef?: string | null;
  proposal: DetectedActionProposal;
  suggestionId?: string | null;
  fromLivePass?: boolean;
  createdAt: string;
}
export interface MeetingActionsResponse {
  meetingId: string;
  actions: DetectedAction[];
  detectedAt: string | null;
  model: string | null;
}
export interface DetectedActionDispatchResponse {
  success: boolean;
  status: DetectedActionStatus;
  externalTaskId?: string;
  externalTaskKey?: string;
  externalTaskUrl?: string;
  messageUrl?: string;
  /** Where a message went: "#launch", "Maya Ross". */
  messageTarget?: string;
  noteId?: string;
  chatPrompt?: string;
  scheduleId?: string;
  calendarEventId?: string;
  error?: string;
}

export const DetectActionSelectionSchema = z.object({
  text: z.string().min(1),
  segmentId: z.string().nullable().optional(),
  startTime: z.number().nullable().optional(),
});
export type DetectActionSelectionInput = z.infer<typeof DetectActionSelectionSchema>;

// Only review-state transitions are allowed from the client; EXECUTED is
// reserved for the dispatch pipeline so a status update can't fake execution.
export const SetActionStatusSchema = z.object({
  status: z.enum(['DISMISSED', 'PENDING']),
});
export type SetActionStatusInput = z.infer<typeof SetActionStatusSchema>;
