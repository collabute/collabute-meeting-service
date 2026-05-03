import { createId } from '@paralleldrive/cuid2';
import type { MemoryInjectionResponse } from '../common';
import type { MeetingRetrievalEvidenceResponse } from '../qa/qa.types';
import {
  formatAgentUserContext,
  selectRelevantAgentMemories,
} from './agent-memory';
import type { AgentMemoryUserContext } from './agent-memory.types';
import type { ChatIntent } from './chat.types';
import type { ConversationScopeMemory } from './pending-disambiguation.types';
import type { EvidenceCollection, EvidenceItem } from './evidence.types';

const DEFAULT_TOOL_RESULT_CONFIDENCE = 0.8;

const clampConfidence = (value: number): number => {
  if (Number.isNaN(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
};

const estimateTokens = (text: string): number => {
  return Math.ceil(text.length / 4);
};

const stringifyEvidence = (value: unknown): string => {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2).slice(0, 1200).trim();
  } catch {
    return String(value).trim();
  }
};

const buildScopeContent = (label: string, details: Record<string, unknown>): string => {
  const lines = Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}: ${String(value)}`);

  return [`${label}`, ...lines].join('\n');
};

export class EvidenceBuilder {
  private items: EvidenceItem[] = [];

  addFromMemory(memory: MemoryInjectionResponse, query = ''): this {
    const content = memory.systemPromptAddendum.trim();
    if (!content) {
      return this;
    }

    this.items.push({
      id: createId(),
      type: 'memory',
      source: {
        kind: 'gateway_memory',
        query,
      },
      content,
      confidence: clampConfidence(memory.confidence),
      timestamp: Date.now(),
      metadata: {
        structuredContext: memory.structuredContext,
        sources: memory.sources,
      },
    });

    return this;
  }

  addFromAgentMemories(memory: MemoryInjectionResponse, query: string, intent: ChatIntent): this {
    const memories = selectRelevantAgentMemories(memory.memories, query, intent);
    for (const item of memories) {
      if (!item.content.trim()) {
        continue;
      }

      this.items.push({
        id: createId(),
        type: 'memory',
        source: {
          kind: 'gateway_memory',
          query,
        },
        content: item.content.trim(),
        confidence: clampConfidence(item.confidence),
        timestamp: new Date(item.lastReferencedAt).getTime() || Date.now(),
        metadata: {
          memoryType: item.type,
          memorySource: item.source,
          memoryId: item.id,
          expiresAt: item.expiresAt,
        },
      });
    }

    return this;
  }

  addFromAgentUserContext(userContext: AgentMemoryUserContext | null, userId: string): this {
    if (!userContext) {
      return this;
    }

    const content = formatAgentUserContext(userContext).trim();
    if (!content) {
      return this;
    }

    this.items.push({
      id: createId(),
      type: 'user_context',
      source: {
        kind: 'user',
        userId,
      },
      content,
      confidence: 0.85,
      timestamp: Date.now(),
      metadata: {
        userContext,
      },
    });

    return this;
  }

  addFromToolResult(
    toolName: string,
    toolCallId: string,
    result: unknown,
    confidence = DEFAULT_TOOL_RESULT_CONFIDENCE,
  ): this {
    const content = stringifyEvidence(result);
    if (!content) {
      return this;
    }

    this.items.push({
      id: createId(),
      type: 'tool_result',
      source: {
        kind: 'tool',
        toolName,
        toolCallId,
      },
      content,
      confidence: clampConfidence(confidence),
      timestamp: Date.now(),
      metadata: {
        toolName,
      },
    });

    return this;
  }

  addFromScopeMemory(scope: ConversationScopeMemory): this {
    if (
      scope.vercel?.projectId ||
      scope.vercel?.teamId ||
      scope.vercel?.deploymentId ||
      scope.vercel?.deploymentUrl ||
      scope.vercel?.logType
    ) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'vercel' },
        content: buildScopeContent('Resolved Vercel scope', {
          projectId: scope.vercel?.projectId,
          projectName: scope.vercel?.projectName,
          teamId: scope.vercel?.teamId,
          deploymentId: scope.vercel?.deploymentId,
          deploymentUrl: scope.vercel?.deploymentUrl,
          logType: scope.vercel?.logType,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'vercel',
        },
      });
    }

    if (scope.posthog?.projectId || scope.posthog?.projectName || scope.posthog?.organizationId) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'posthog' },
        content: buildScopeContent('Resolved PostHog scope', {
          organizationId: scope.posthog?.organizationId,
          organizationName: scope.posthog?.organizationName,
          projectId: scope.posthog?.projectId,
          projectName: scope.posthog?.projectName,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'posthog',
        },
      });
    }

    if (scope.slack?.channelId || scope.slack?.channelName || scope.slack?.threadTs) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'slack' },
        content: buildScopeContent('Resolved Slack scope', {
          channelId: scope.slack.channelId,
          channelName: scope.slack.channelName,
          threadTs: scope.slack.threadTs,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'slack',
        },
      });
    }

    if (scope.linear?.teamId || scope.linear?.issueId || scope.linear?.issueKey) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'linear' },
        content: buildScopeContent('Resolved Linear scope', {
          teamId: scope.linear.teamId,
          issueId: scope.linear.issueId,
          issueKey: scope.linear.issueKey,
          issueTitle: scope.linear.issueTitle,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'linear',
        },
      });
    }

    if (scope.jira?.issueId || scope.jira?.issueKey || scope.jira?.projectKey || scope.jira?.projectId) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'jira' },
        content: buildScopeContent('Resolved Jira scope', {
          issueId: scope.jira.issueId,
          issueKey: scope.jira.issueKey,
          issueSummary: scope.jira.issueSummary,
          projectId: scope.jira.projectId,
          projectKey: scope.jira.projectKey,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'jira',
        },
      });
    }

    if (scope.task?.taskId || scope.task?.taskKey || scope.task?.taskTitle) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'task' },
        content: buildScopeContent('Resolved task scope', {
          taskId: scope.task.taskId,
          taskKey: scope.task.taskKey,
          taskTitle: scope.task.taskTitle,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'task',
        },
      });
    }

    if (scope.meeting?.meetingId || scope.meeting?.meetingTitle) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'meeting' },
        content: buildScopeContent('Resolved meeting scope', {
          meetingId: scope.meeting.meetingId,
          meetingTitle: scope.meeting.meetingTitle,
          meetingDate: scope.meeting.meetingDate,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'meeting',
        },
      });
    }

    if (scope.calendar?.eventId || scope.calendar?.eventTitle) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'calendar' },
        content: buildScopeContent('Resolved calendar scope', {
          eventId: scope.calendar.eventId,
          eventTitle: scope.calendar.eventTitle,
          eventDate: scope.calendar.eventDate,
        }),
        confidence: 1,
        timestamp: Date.now(),
        metadata: {
          scope: 'calendar',
        },
      });
    }

    if (scope.lastIntent || scope.lastToolCalls?.length || scope.topics?.length) {
      this.items.push({
        id: createId(),
        type: 'scope_memory',
        source: { kind: 'scope', key: 'conversation' },
        content: buildScopeContent('Conversation memory', {
          lastIntent: scope.lastIntent,
          lastToolCalls: scope.lastToolCalls?.join(', '),
          topics: scope.topics?.join(', '),
        }),
        confidence: 0.9,
        timestamp: Date.now(),
        metadata: {
          scope: 'conversation',
        },
      });
    }

    return this;
  }

  addFromRetrieval(retrieval: MeetingRetrievalEvidenceResponse): this {
    const items = [...retrieval.memory.items, ...retrieval.fallback.items].slice(0, 5);
    for (const item of items) {
      const content = item.text.trim();
      if (!content) {
        continue;
      }

      this.items.push({
        id: createId(),
        type: 'retrieval',
        source: {
          kind: 'retrieval',
          query: retrieval.query,
          meetingId: retrieval.meetingId,
        },
        content,
        confidence: clampConfidence(item.score),
        timestamp: item.timestamp ? new Date(item.timestamp).getTime() : Date.now(),
        metadata: {
          retrievalType: item.type,
          source: item.source,
          itemId: item.id,
          itemMetadata: item.metadata,
        },
      });
    }

    return this;
  }

  prune(maxTokens: number): this {
    if (maxTokens <= 0 || this.items.length === 0) {
      return this;
    }

    const ranked = [...this.items].sort((a, b) => {
      if (b.confidence !== a.confidence) {
        return b.confidence - a.confidence;
      }
      return b.timestamp - a.timestamp;
    });

    const kept: EvidenceItem[] = [];
    let totalTokens = 0;
    for (const item of ranked) {
      const itemTokens = estimateTokens(item.content);
      if (kept.length > 0 && totalTokens + itemTokens > maxTokens) {
        continue;
      }
      kept.push(item);
      totalTokens += itemTokens;
      if (totalTokens >= maxTokens) {
        break;
      }
    }

    this.items = kept.sort((a, b) => a.timestamp - b.timestamp);
    return this;
  }

  buildPromptSection(): string {
    if (this.items.length === 0) {
      return '';
    }

    const lines = ['## Evidence (use this to skip redundant tool calls)'];
    for (const item of this.items) {
      lines.push('');
      lines.push(`[${this.labelForItem(item)}, confidence: ${item.confidence.toFixed(2)}]`);
      for (const line of item.content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        lines.push(`- ${trimmed}`);
      }
      lines.push(`- Source: ${this.describeSource(item)}`);
    }

    return lines.join('\n');
  }

  getCollection(): EvidenceCollection {
    const totalTokens = this.items.reduce((sum, item) => sum + estimateTokens(item.content), 0);
    const maxConfidence = this.items.reduce((max, item) => Math.max(max, item.confidence), 0);

    return {
      items: [...this.items],
      maxConfidence,
      totalTokens,
    };
  }

  private labelForItem(item: EvidenceItem): string {
    switch (item.type) {
      case 'memory':
        return 'Memory';
      case 'tool_result':
        return `Tool result: ${item.source.kind === 'tool' ? item.source.toolName : 'unknown'}`;
      case 'scope_memory':
        return 'Scope memory';
      case 'retrieval':
        return 'Retrieval';
      case 'user_context':
        return 'User context';
      case 'decision':
        return 'Decision';
      default:
        return 'Evidence';
    }
  }

  private describeSource(item: EvidenceItem): string {
    switch (item.source.kind) {
      case 'gateway_memory':
        return item.source.query ? `gateway_memory (query: ${item.source.query})` : 'gateway_memory';
      case 'tool':
        return `${item.source.toolName} (${item.source.toolCallId})`;
      case 'scope':
        return `conversation scope (${item.source.key})`;
      case 'retrieval':
        return item.source.meetingId
          ? `retrieval for meeting ${item.source.meetingId}`
          : 'retrieval';
      case 'user':
        return `user (${item.source.userId})`;
      default:
        return 'unknown';
    }
  }
}
