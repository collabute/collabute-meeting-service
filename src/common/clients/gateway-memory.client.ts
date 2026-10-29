import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  AgentMemory,
  AgentMemoryStoreRequest,
  AgentMemoryUserContext,
} from '../../chat/agent-memory.types';

export type MemoryIntentType =
  | 'chat'
  | 'qa'
  | 'summary'
  | 'title'
  | 'topic_extraction'
  | 'decision_extraction'
  | 'suggestion_ai'
  | 'suggestion_generation'
  | 'triage'
  | 'message_evaluation'
  | 'calendar_reminder';

export interface MemoryInjectionRequest {
  userId: string;
  organizationId: string;
  intentType: MemoryIntentType;
  query?: string;
  embedding?: number[];
  meetingId?: string;
  channelId?: string;
  /**
   * `background` for reads no person is waiting on (briefings, prep facts,
   * reminders, post-meeting processing): the gateway returns memories without
   * marking them used, so stale ones still age out. Defaults to `interactive`.
   */
  purpose?: MemoryReadPurpose;
}

export type MemoryReadPurpose = 'interactive' | 'background';

/** One line of the user's memory index. */
export interface MemoryIndexEntry {
  name: string;
  description: string;
  type: string;
}

/**
 * Every memory the user has, one line each, so Flow can fetch full bodies by
 * name. Only the gateway's Postgres memory store sets it (chat and qa intents).
 */
export interface MemoryIndex {
  entries: MemoryIndexEntry[];
  text: string;
  /** Every active memory, including any left out of `entries`. */
  total: number;
  truncated: boolean;
}

export interface MemoryInjectionResponse {
  systemPromptAddendum: string;
  structuredContext: Record<string, unknown>;
  confidence: number;
  sources: string[];
  memories: AgentMemory[];
  userContext: AgentMemoryUserContext | null;
  memoryIndex?: MemoryIndex;
}

/** Guidance the user wrote on a folder holding what a chat is about. */
export interface FolderInstructions {
  name: string;
  instructions: string;
}

export interface EmbedResponse {
  embeddings: number[][];
}

export type CompanyBrainSourceType = 'meeting_transcript' | 'document' | 'notes' | 'pasted_text';

export interface CompanyBrainSource {
  id: string;
  title: string;
  sourceType: CompanyBrainSourceType;
  sourceRef?: string;
  meetingId?: string;
  tags: string[];
  status: 'ready' | 'removed';
  contentHash: string;
  characterCount: number;
  chunkCount: number;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyBrainSearchResult {
  sourceId: string;
  sourceTitle: string;
  sourceType: CompanyBrainSourceType;
  chunkIndex: number;
  excerpt: string;
  score: number;
}

export interface UserContextResponse {
  recentMeetings: Array<{
    id: string;
    title: string;
    summary?: string;
    startTime: string;
  }>;
  pendingTasks: Array<{
    id: string;
    title: string;
    status: string;
    priority: string;
  }>;
  recentDecisions: Array<{
    id: string;
    title: string;
    description: string;
    decisionType: string;
  }>;
  frequentTopics: Array<{
    id: string;
    name: string;
  }>;
}

export type TrustOutcome = 'accepted' | 'edited' | 'dismissed';
export type TrustLevel = 'learning' | 'low' | 'medium' | 'high';
export type TrustPolicy = 'ask_first' | 'confirm_preview' | 'auto_execute_reversible';
export type TrustToolRisk = 'read' | 'mutate_internal' | 'mutate_external' | 'destructive';

export interface TrustProfile {
  score: number;
  level: TrustLevel;
  policy: TrustPolicy;
  reasons: string[];
  outcomes: {
    accepted: number;
    edited: number;
    dismissed: number;
    total: number;
    windowDays: number;
  };
  requirements: {
    minOutcomesRequired: number;
    minActiveDaysRequired: number;
  };
}

export interface AutonomyDecision {
  allowed: boolean;
  mode: 'ask_first' | 'confirm_preview' | 'auto_execute';
  reason: string;
  reasons: string[];
  trust: TrustProfile;
}

export interface TrustOutcomeRecordRequest {
  userId: string;
  organizationId: string;
  outcome: TrustOutcome;
  actionKind: string;
  surface: string;
  toolRisk?: TrustToolRisk;
  provider?: string;
  targetType?: string;
  targetId?: string;
  autoExecuted?: boolean;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
}

export interface TrustEvaluationRequest {
  userId: string;
  organizationId: string;
  actionKind: string;
  surface: string;
  toolRisk: TrustToolRisk;
  provider?: string;
  reversible: boolean;
  destructive?: boolean;
  bulk?: boolean;
  ambiguous?: boolean;
  confidence?: number;
}

const TIMEOUT = 5000;
/** Company-brain reads embed the query and run a vector search; 5s timed out in production. */
const COMPANY_BRAIN_READ_TIMEOUT = 12_000;
/** Read before every meeting overview; a slow gateway falls back to the organization default. */
const USER_LANGUAGE_TIMEOUT = 1500;
/** The gateway may wait up to 15s for Memgraph before it confirms a forget. */
const FORGET_CONVERSATION_TIMEOUT = 20_000;

const TRUST_UNAVAILABLE_PROFILE: TrustProfile = {
  score: 54,
  level: 'learning',
  policy: 'ask_first',
  reasons: ['Trust evaluation is unavailable, so confirmation is required.'],
  outcomes: {
    accepted: 0,
    edited: 0,
    dismissed: 0,
    total: 0,
    windowDays: 30,
  },
  requirements: {
    minOutcomesRequired: 6,
    minActiveDaysRequired: 2,
  },
};

/**
 * Client for gateway memory + embedding endpoints.
 * Graceful fallback: returns empty results on failure, never blocks AI calls.
 */
@Injectable()
export class GatewayMemoryClient {
  private readonly logger = new Logger(GatewayMemoryClient.name);
  private readonly gatewayUrl: string;
  private readonly internalKey: string;

  constructor(private readonly config: ConfigService) {
    this.gatewayUrl =
      this.config.get<string>('API_GATEWAY_URL') ??
      this.config.get<string>('GATEWAY_URL') ??
      'http://localhost:8080';
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY') ?? '';
  }

  /** The user's folder instructions for a meeting, task, or calendar event. */
  async getFolderInstructions(request: {
    userId: string;
    meetingId?: string;
    taskId?: string;
    eventId?: string;
  }): Promise<FolderInstructions[]> {
    if (!request.meetingId && !request.taskId && !request.eventId) return [];
    try {
      const response = await this.post<{ folders?: FolderInstructions[] }>(
        '/internal/context/folder-instructions',
        request,
      );
      return response.folders ?? [];
    } catch (error) {
      this.logger.warn('Folder instructions lookup failed', error);
      return [];
    }
  }

  /** The language the user's app is set to, or null when never saved or the gateway can't say. */
  async getUserLanguage(userId: string): Promise<string | null> {
    try {
      const response = await this.post<{ language?: string | null }>(
        '/internal/context/user-language',
        { userId },
        USER_LANGUAGE_TIMEOUT,
      );
      return response.language ?? null;
    } catch (error) {
      this.logger.warn(`User language lookup failed for user ${userId}`, error);
      return null;
    }
  }

  /** Fetch memory context for an AI intent */
  async getMemory(request: MemoryInjectionRequest): Promise<MemoryInjectionResponse> {
    try {
      const response = await this.post<Partial<MemoryInjectionResponse>>(
        '/internal/context/memory',
        request,
      );
      return {
        systemPromptAddendum: response.systemPromptAddendum ?? '',
        structuredContext: response.structuredContext ?? {},
        confidence: response.confidence ?? 0,
        sources: response.sources ?? [],
        memories: response.memories ?? [],
        userContext: response.userContext ?? null,
        ...(response.memoryIndex ? { memoryIndex: response.memoryIndex } : {}),
      };
    } catch (error) {
      this.logger.warn(`Memory injection failed for intent=${request.intentType}`, error);
      return {
        systemPromptAddendum: '',
        structuredContext: {},
        confidence: 0,
        sources: [],
        memories: [],
        userContext: null,
      };
    }
  }

  async storeMemories(request: AgentMemoryStoreRequest): Promise<{ success: boolean }> {
    if (request.memories.length === 0) {
      return { success: true };
    }

    try {
      await this.post('/internal/context/memory/store', request);
      return { success: true };
    } catch (error) {
      this.logger.warn(`Memory store failed for user ${request.userId}`, error);
      return { success: false };
    }
  }

  /**
   * Forget everything the gateway graph learned from one chat. Returns false
   * when the gateway could not confirm it, so callers can keep the chat.
   */
  async forgetConversation(request: {
    userId: string;
    organizationId: string;
    conversationId: string;
  }): Promise<boolean> {
    try {
      await this.post(
        '/internal/context/memory/forget-conversation',
        request,
        FORGET_CONVERSATION_TIMEOUT,
      );
      return true;
    } catch (error) {
      this.logger.warn(`Forgetting conversation failed for user ${request.userId}`, error);
      return false;
    }
  }

  /** Generate embeddings via gateway (cached) */
  async embed(texts: string[]): Promise<number[][]> {
    try {
      const result = await this.post<EmbedResponse>('/internal/context/embed', {
        texts,
      });
      return result.embeddings;
    } catch (error) {
      this.logger.warn('Embedding request failed', error);
      return [];
    }
  }

  /** Generate embedding for a single text */
  async embedOne(text: string): Promise<number[] | null> {
    const results = await this.embed([text]);
    return results[0] ?? null;
  }

  /** Fetch user context from the memory graph (recent meetings, pending tasks, decisions, topics) */
  async getUserContext(userId: string, organizationId: string): Promise<UserContextResponse> {
    try {
      return await this.post<UserContextResponse>('/internal/context/user', {
        userId,
        organizationId,
      });
    } catch (error) {
      this.logger.warn(`User context fetch failed for user ${userId}`, error);
      return {
        recentMeetings: [],
        pendingTasks: [],
        recentDecisions: [],
        frequentTopics: [],
      };
    }
  }

  /** Record a canonical suggestion outcome for trust scoring. */
  async recordTrustOutcome(
    request: TrustOutcomeRecordRequest,
  ): Promise<{ recorded: number; trust?: TrustProfile }> {
    try {
      return await this.post<{ recorded: number; trust: TrustProfile }>(
        '/internal/context/trust/outcome',
        request,
      );
    } catch (error) {
      this.logger.warn(
        `Trust outcome recording failed for action=${request.actionKind} outcome=${request.outcome}`,
        error,
      );
      return { recorded: 0 };
    }
  }

  /** Evaluate whether a prepared action may auto-execute. */
  async evaluateTrust(request: TrustEvaluationRequest): Promise<AutonomyDecision> {
    try {
      return await this.post<AutonomyDecision>('/internal/context/trust/evaluate', request);
    } catch (error) {
      this.logger.warn(`Trust evaluation failed for action=${request.actionKind}`, error);
      return {
        allowed: false,
        mode: 'ask_first',
        reason: 'Trust evaluation is unavailable.',
        reasons: [...TRUST_UNAVAILABLE_PROFILE.reasons],
        trust: TRUST_UNAVAILABLE_PROFILE,
      };
    }
  }

  async ingestCompanyBrainSource(request: {
    organizationId: string;
    createdBy: string;
    title: string;
    content: string;
    sourceType: CompanyBrainSourceType;
    sourceRef?: string;
    meetingId?: string;
    tags?: string[];
    idempotencyKey?: string;
    sourceId?: string;
  }): Promise<CompanyBrainSource> {
    return this.post<CompanyBrainSource>('/internal/context/company-brain/ingest', request, 60_000);
  }

  async searchCompanyBrain(request: {
    organizationId: string;
    query: string;
    limit?: number;
  }): Promise<{ results: CompanyBrainSearchResult[] }> {
    return this.post('/internal/context/company-brain/search', request, COMPANY_BRAIN_READ_TIMEOUT);
  }

  async getCompanyBrainSource(request: {
    organizationId: string;
    sourceId: string;
    offset?: number;
    limit?: number;
  }): Promise<CompanyBrainSource & { chunks: Array<{ index: number; content: string }> }> {
    return this.post('/internal/context/company-brain/source', request, COMPANY_BRAIN_READ_TIMEOUT);
  }

  async listCompanyBrainSources(request: {
    organizationId: string;
    status?: 'ready' | 'removed';
    offset?: number;
    limit?: number;
  }): Promise<{ sources: CompanyBrainSource[] }> {
    return this.post('/internal/context/company-brain/sources', request);
  }

  async removeCompanyBrainSource(request: {
    organizationId: string;
    sourceId: string;
    removedBy: string;
  }): Promise<{ removed: boolean; sourceId: string }> {
    return this.post('/internal/context/company-brain/remove', request);
  }

  private async post<T>(path: string, body: unknown, timeoutMs = TIMEOUT): Promise<T> {
    const url = `${this.gatewayUrl}${path}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(
          `Gateway memory request failed code=MEMORY_UPSTREAM_ERROR status=${response.status}`,
        );
      }

      return response.json() as Promise<T>;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`Gateway ${path} timeout after ${timeoutMs}ms`);
      }

      throw error;
    }
  }
}
