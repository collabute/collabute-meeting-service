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
    title: string;
    startTime: string;
    endTime: string;
    attendees?: string[];
    description?: string;
    location?: string;
  };
}

export interface PendingUpdateCalendarEvent {
  action: 'update_calendar_event';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    googleEventId: string;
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

export type PendingAction =
  | PendingTaskAction
  | PendingCreateCalendarEvent
  | PendingUpdateCalendarEvent
  | PendingCreateEmail;

export type TaskProviderType = 'LINEAR' | 'JIRA';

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
