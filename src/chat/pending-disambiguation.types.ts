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
    logType?: 'runtime' | 'build';
  };
  slack?: {
    channelId?: string;
  };
  linear?: {
    teamId?: string;
  };
}

export const PENDING_DISAMBIGUATION_KEY_PREFIX = 'pending:disambiguation:';
export const PENDING_DISAMBIGUATION_TTL_SECONDS = 600;
export const CONVERSATION_SCOPE_KEY_PREFIX = 'chat:scope:';
