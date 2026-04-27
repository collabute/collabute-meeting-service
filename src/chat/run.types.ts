/**
 * Structured Run object for capturing the full lifecycle of a chat interaction.
 *
 * Previously, routing decisions, tool calls, evidence, and metadata were
 * scattered across local variables. The Run object centralizes them so
 * every interaction has a queryable, persistent record.
 *
 * Phase 1 of the AI State Management Plan: creating the type definitions
 * and Redis-backed storage. Integration into the streaming loop comes next.
 */

import type { ChatIntent } from './chat.types';
import type { EvidenceItem, EvidenceSource, EvidenceType } from './evidence.types';

export type RunStatus = 'routing' | 'streaming' | 'completed' | 'failed';

export interface RunToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: {
    type: string;
    data: Record<string, unknown>;
  };
  error?: string;
  durationMs: number;
  fromCache: boolean;
}

export type { EvidenceType, EvidenceSource };

export interface EvidenceRecord extends EvidenceItem {
  used: boolean;
}

export interface RunRetryAttempt {
  attempt: number;
  reason: string;
  originalTools: string[];
  broadenedTools: string[];
  timestamp: number;
}

export interface RunInput {
  message: string;
  history: Array<{
    role: 'user' | 'assistant';
    content: string;
  }>;
  historyLength: number;
  hasAttachments: boolean;
  meetingId?: string;
  userName?: string | null;
  userEmail?: string;
  organizationName?: string | null;
  role?: string;
  permissions?: string[];
  intent?: ChatIntent;
}

export interface RunRouting {
  primaryIntent: ChatIntent;
  candidateIntents: ChatIntent[];
  routeReason: string;
  selectedTools: string[];
  retryMode: 'none' | 'broaden-on-unavailable-tool';
  retries: RunRetryAttempt[];
}

export interface RunOutput {
  response: string;
  artifactType?: string;
  requiresConfirmation?: boolean;
}

export interface RunMetadata {
  model: string;
  startTime: number;
  firstTokenTime?: number;
  endTime?: number;
  totalTokens?: number;
  casual: boolean;
  replayOfRunId?: string;
  requestedIntentOverride?: ChatIntent;
}

export interface Run {
  id: string;
  conversationId: string;
  userId: string;
  organizationId: string;

  input: RunInput;
  routing: RunRouting;
  toolCalls: RunToolCall[];
  evidence: EvidenceRecord[];
  output: RunOutput;

  metadata: RunMetadata;
  status: RunStatus;
  error?: string;
}

export interface ReplayRunResult {
  originalRun: Run;
  replayRun: Run | null;
  replayConversationId: string;
}

export const RUN_KEY_PREFIX = 'run:';
export const RUN_CONVERSATION_KEY_PREFIX = 'run:conversation:';
export const RUN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
