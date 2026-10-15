/**
 * Pending action types for human-in-the-loop tool confirmation.
 * Actions are stored in Redis with 5-min TTL and executed only after user confirms.
 */

export interface PendingCreateCalendarEvent {
  action: 'create_calendar_event';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    provider: 'outlook';
    title: string;
    startTime: string;
    endTime: string;
    attendees?: string[];
    description?: string;
    location?: string;
  };
}

export interface PendingCreateSchedule {
  action: 'create_schedule';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    kind: 'ONE_SHOT' | 'RECURRING';
    name: string;
    prompt: string;
    timezone: string;
    scheduleSpec:
      | { type: 'once'; runAt: string }
      | { type: 'cron'; expression: string }
      | { type: 'rrule'; rrule: string };
    deadlineSpec?: { type: 'absolute' | 'offset_hours'; value: string | number } | null;
    trustMode: 'ask_first' | 'confirm_preview' | 'auto_execute';
    delivery?: { inbox?: boolean; email?: boolean; slack?: boolean; imessage?: boolean };
    context?: Record<string, unknown> | null;
    source?: 'chat' | 'meeting' | 'manual';
    sourceMeetingId?: string | null;
  };
}

export interface PendingUpdateCalendarEvent {
  action: 'update_calendar_event';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    provider: 'google' | 'outlook';
    externalEventId: string;
    currentValues: Record<string, unknown>;
    proposedChanges: Record<string, unknown>;
  };
}

export interface PendingCreateEmail {
  action: 'create_email';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
  };
}

export type PendingTaskAction =
  | PendingCreateTask
  | PendingBulkCreateTasks
  | PendingUpdateTask
  | PendingAssignTask;

/** Cloud coding agents that can implement a task. Order matches the gateway. */
export const CODING_AGENT_PROVIDERS = ['cursor', 'tembo', 'devin'] as const;
export type CodingAgentProvider = (typeof CODING_AGENT_PROVIDERS)[number];

export function parseCodingAgentProvider(value: unknown): CodingAgentProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return (CODING_AGENT_PROVIDERS as readonly string[]).includes(normalized)
    ? (normalized as CodingAgentProvider)
    : undefined;
}

export interface PendingImplementTask {
  action: 'implement';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    taskId: string;
    taskKey?: string;
    title?: string;
    suggestedRepo?: string;
    suggestedProvider?: CodingAgentProvider;
    suggestedBranch?: string;
  };
}

export type PendingAction =
  | PendingTaskAction
  | PendingImplementTask
  | PendingIngestCompanyBrain
  | PendingCorrectCompanyBrain
  | PendingRemoveCompanyBrain
  | PendingCreateCalendarEvent
  | PendingCreateSchedule
  | PendingUpdateCalendarEvent
  | PendingCreateEmail
  | PendingSendSlackMessage
  | PendingSendTeamsMessage
  | PendingCreateLinearSubIssue
  | PendingUpdateLinearIssue
  | PendingCreateJiraSubTask
  | PendingUpdateJiraIssue
  | PendingCreateNotionPage
  | PendingUpdateNotionPage;

export interface PendingIngestCompanyBrain {
  action: 'ingest_company_brain';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    title: string;
    content: string;
    sourceType: 'meeting_transcript' | 'document' | 'notes' | 'pasted_text';
    sourceRef?: string;
    meetingId?: string;
    tags?: string[];
    idempotencyKey?: string;
  };
}

export interface PendingCorrectCompanyBrain {
  action: 'correct_company_brain';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    sourceId: string;
    currentTitle: string;
    title: string;
    content: string;
    sourceType: 'meeting_transcript' | 'document' | 'notes' | 'pasted_text';
    sourceRef?: string;
    meetingId?: string;
    tags?: string[];
  };
}

export interface PendingRemoveCompanyBrain {
  action: 'remove_company_brain';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    sourceId: string;
    title: string;
    characterCount: number;
    chunkCount: number;
  };
}

// --- Slack message pending action ---

export interface PendingSendSlackMessage {
  action: 'send_slack_message';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    channelId: string;
    text: string;
    threadTs?: string;
  };
}

// --- Microsoft Teams message pending action ---

export interface PendingSendTeamsMessage {
  action: 'send_teams_message';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    channelId: string;
    text: string;
    replyToId?: string;
  };
}

// --- Notion pending actions ---

export interface PendingCreateNotionPage {
  action: 'create_notion_page';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    parent: {
      kind: 'page' | 'data_source';
      id: string;
      name?: string;
    };
    title: string;
    markdown?: string;
    properties?: Record<string, unknown>;
  };
}

export interface PendingUpdateNotionPage {
  action: 'update_notion_page';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    pageId: string;
    pageTitle?: string;
    pageUrl?: string;
    mode: 'append' | 'properties';
    markdown?: string;
    properties?: Record<string, unknown>;
    archived?: boolean;
  };
}

// --- Linear pending actions ---

export interface PendingCreateLinearSubIssue {
  action: 'create_linear_sub_issue';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    parentIssueId: string;
    title: string;
    description?: string;
    priority?: number;
  };
}

export interface PendingUpdateLinearIssue {
  action: 'update_linear_issue';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    issueId: string;
    title?: string;
    description?: string;
    priority?: number;
    addComment?: string;
  };
}

// --- Jira pending actions ---

export interface PendingCreateJiraSubTask {
  action: 'create_jira_sub_task';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    parentIssueId: string;
    summary: string;
    description?: string;
    priorityName?: string;
  };
}

export interface PendingUpdateJiraIssue {
  action: 'update_jira_issue';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    issueId: string;
    summary?: string;
    description?: string;
    priorityName?: string;
    addComment?: string;
  };
}

export type TaskProviderType = 'LINEAR' | 'JIRA' | 'COLLABUTE';

export interface PendingCreateTask {
  action: 'create';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    title: string;
    description?: string;
    priority?: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
    assigneeEmail?: string;
    assigneeExternalId?: string;
    assigneeName?: string;
    dueDate?: string;
    projectId?: string;
  };
}

export interface PendingBulkCreateTasks {
  action: 'bulk_create';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    tasks: Array<{
      title: string;
      description?: string;
      priority?: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
      assigneeEmail?: string;
      assigneeExternalId?: string;
      assigneeName?: string;
      dueDate?: string;
      projectId?: string;
    }>;
  };
}

export interface PendingUpdateTask {
  action: 'update';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    taskId: string;
    taskKey?: string;
    currentValues: Record<string, unknown>;
    proposedChanges: Record<string, unknown>;
  };
}

export interface PendingAssignTask {
  action: 'assign';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    taskId: string;
    taskKey?: string;
    currentAssigneeId?: string;
    currentAssigneeName?: string;
    newAssigneeEmail: string;
    newAssigneeExternalId?: string;
    newAssigneeName?: string;
  };
}

export const PENDING_ACTION_TTL_SECONDS = 300; // 5 minutes
export const PENDING_ACTION_KEY_PREFIX = 'pending:action:';
export const PENDING_ACTION_RESULT_TTL_SECONDS = 86_400; // 24 hours
export const PENDING_ACTION_RESULT_KEY_PREFIX = 'pending:action-result:';
export const PENDING_ACTION_EXECUTION_TTL_SECONDS = 86_400; // 24 hours
export const PENDING_ACTION_EXECUTION_KEY_PREFIX = 'pending:action-execution:';
// Longer than the service's longest bounded AI/provider request deadline.
export const PENDING_ACTION_LOCK_TTL_SECONDS = 360;
export const PENDING_ACTION_LOCK_KEY_PREFIX = 'pending:action-lock:';
