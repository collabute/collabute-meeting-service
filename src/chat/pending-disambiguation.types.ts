import type { ChatIntent } from './chat.types';

export interface DisambiguationOption {
  id: string;
  label: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface PendingDisambiguation {
  id: string;
  status: 'pending' | 'resolved' | 'expired';
  intent: ChatIntent;
  scope: string;
  orgId: string;
  userId: string;
  conversationId: string;
  message: string;
  options: DisambiguationOption[];
  createdAt: string;
  expiresAt: string;
}

export interface DisambiguationPromptResult {
  type: 'disambiguation_prompt';
  pendingId: string;
  scope: string;
  title: string;
  description?: string;
  options: DisambiguationOption[];
  required: true;
  expiresAt: string;
  conversationId: string;
  originTool: string;
  error?: string;
}

export interface ConversationScopeMemory {
  vercel?: {
    teamId?: string;
    projectId?: string;
    projectName?: string;
    deploymentId?: string;
    deploymentUrl?: string;
    logType?: 'runtime' | 'build';
  };
  posthog?: {
    organizationId?: string;
    organizationName?: string;
    projectId?: string;
    projectName?: string;
  };
  slack?: {
    channelId?: string;
    channelName?: string;
    threadTs?: string;
  };
  linear?: {
    teamId?: string;
    issueId?: string;
    issueKey?: string;
    issueTitle?: string;
  };
  jira?: {
    issueId?: string;
    issueKey?: string;
    issueSummary?: string;
    projectId?: string;
    projectKey?: string;
  };
  task?: {
    taskId?: string;
    taskKey?: string;
    taskTitle?: string;
  };
  meeting?: {
    meetingId?: string;
    meetingTitle?: string;
    meetingDate?: string;
  };
  calendar?: {
    eventId?: string;
    eventTitle?: string;
    eventDate?: string;
  };
  topics?: string[];
  lastIntent?: ChatIntent;
  lastToolCalls?: string[];
}

export const PENDING_DISAMBIGUATION_KEY_PREFIX = 'pending:disambiguation:';
export const PENDING_DISAMBIGUATION_TTL_SECONDS = 600;
export const CONVERSATION_SCOPE_KEY_PREFIX = 'chat:scope:';
