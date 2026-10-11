import { pgTable, text, real, boolean, jsonb, timestamp, index } from 'drizzle-orm/pg-core';
import { createId } from './utils';

export interface DetectedActionProposalJson {
  kind:
    | 'CREATE_TASK'
    | 'LOG_DECISION'
    | 'SAVE_NOTE'
    | 'SEND_MESSAGE'
    | 'ASK_AI'
    | 'CREATE_CALENDAR_EVENT'
    | 'CREATE_SCHEDULE';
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

/**
 * What dispatching a detected action produced, so the meeting trail can link
 * to it. Only the fields for the action's kind are set. Mirrors the gateway.
 */
export interface DetectedActionResultJson {
  externalTaskId?: string | null;
  externalTaskKey?: string | null;
  externalTaskUrl?: string | null;
  channel?: 'slack' | 'teams' | null;
  channelId?: string | null;
  messageTs?: string | null;
  messageUrl?: string | null;
  /** Who the message went to: "#launch", "Maya Ross". */
  messageTarget?: string | null;
  scheduleId?: string | null;
  calendarEventId?: string | null;
  noteId?: string | null;
}

export const meetingDetectedActions = pgTable(
  'meeting_detected_actions',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    meetingId: text('meeting_id').notNull(),
    transcriptionId: text('transcription_id').notNull(),
    organizationId: text('organization_id').notNull(),
    intent: text('intent').notNull(),
    kind: text('kind').notNull(),
    routing: text('routing').notNull().default('DIRECT'),
    status: text('status').notNull().default('PENDING'),
    confidence: real('confidence').notNull().default(0.8),
    spanSegmentId: text('span_segment_id'),
    spanStartTime: real('span_start_time'),
    spanEndTime: real('span_end_time'),
    spanQuote: text('span_quote').notNull().default(''),
    overviewRef: text('overview_ref'),
    proposal: jsonb('proposal').$type<DetectedActionProposalJson>().notNull(),
    suggestionId: text('suggestion_id'),
    result: jsonb('result').$type<DetectedActionResultJson>(),
    executedAt: timestamp('executed_at', { withTimezone: true }),
    fromLivePass: boolean('from_live_pass').notNull().default(false),
    aiModel: text('ai_model').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('meeting_detected_actions_meeting_id_idx').on(table.meetingId),
    index('meeting_detected_actions_organization_id_idx').on(table.organizationId),
    index('meeting_detected_actions_status_idx').on(table.status),
  ],
);
