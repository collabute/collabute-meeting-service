import { createId } from '@paralleldrive/cuid2';
import { z } from 'zod';
import type { VercelAiService } from '../ai';
import { DEFAULT_CHAT_MODEL } from '../common/constants';
import type { ChatIntent } from './chat.types';
import { withoutAppHint } from './memory-extraction-gate';
import type {
  AgentMemory,
  AgentMemorySource,
  AgentMemoryType,
  AgentMemoryUserContext,
} from './agent-memory.types';

export interface AgentMemoryConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

const AGENT_MEMORY_SCHEMA = z.object({
  type: z.enum(['fact', 'preference', 'decision', 'context']),
  content: z.string().min(1),
  source: z.enum(['conversation', 'meeting', 'user_explicit']),
  confidence: z.number().min(0).max(1),
  expiresAt: z.string().optional(),
});

const AGENT_MEMORY_EXTRACTION_SCHEMA = z.object({
  memories: z.array(AGENT_MEMORY_SCHEMA).max(8).default([]),
});

const INTENT_KEYWORDS: Record<ChatIntent, RegExp[]> = {
  general: [],
  calendar: [/\bcalendar|schedule|availability|event\b/i],
  meeting: [/\bmeeting|meetings|recap|summary|decision|action item\b/i],
  task: [/\btask|tasks|todo|issue|linear|assignee|owner|status\b/i],
  slack: [/\bslack|channel|thread|reply|message|dm\b/i],
  vercel: [/\bvercel|deploy(?:ment)?|runtime|build|billing|logs?\b/i],
  github: [/\bgithub|gh\b|pull request|repo(?:sitory|sitories)?|workflow run|github actions\b/i],
  posthog: [/\bposthog|analytics|funnel|dashboard|hogql|conversion|error tracking|llm cost\b/i],
  notion: [/\bnotion\b|\bwiki\b/i],
  gmail: [/\bgmail\b|\bemail(?:s)?\b|\binbox\b|\bmail\b|\bthread\b/i],
  web: [/\bweb search\b|\bsearch the web\b|\bgoogle\b|\bnews\b/i],
  // Forms ask about the user and the company, so keep profile-style facts.
  browser: [
    /\bcompany|founder|founded|role|background|revenue|mrr|arr|customers?|users?|team|funding|raised|mission|product|traction\b/i,
  ],
  // Formatting and branding preferences shape the files the agent makes.
  artifact: [/\bformat|style|brand|colou?rs?|font|template|layout|pdf|docx|word|slides?\b/i],
  insights: [/\bfeedback|customer|user|insight|recommendation|pain point\b/i],
};

const QUERY_TOKEN_REGEX = /[a-z0-9][a-z0-9._:-]*/gi;

const extractQueryTokens = (query: string): string[] => {
  const matches: string[] = query.toLowerCase().match(QUERY_TOKEN_REGEX) ?? [];
  return [...new Set(matches.filter((token) => token.length >= 3))];
};

const isMemoryRelevant = (
  memory: AgentMemory,
  query: string,
  intent: ChatIntent,
): boolean => {
  const normalizedContent = memory.content.toLowerCase();
  const queryTokens = extractQueryTokens(query);

  if (queryTokens.some((token) => normalizedContent.includes(token))) {
    return true;
  }

  return INTENT_KEYWORDS[intent].some((pattern) => pattern.test(memory.content));
};

export function selectRelevantAgentMemories(
  memories: AgentMemory[],
  query: string,
  intent: ChatIntent,
): AgentMemory[] {
  const selected = memories.filter((memory) => {
    if (memory.confidence >= 0.8) {
      return true;
    }
    if (memory.confidence >= 0.5) {
      return isMemoryRelevant(memory, query, intent);
    }
    return extractQueryTokens(query).some((token) => memory.content.toLowerCase().includes(token));
  });

  return selected
    .sort((a, b) => {
      if (b.confidence !== a.confidence) {
        return b.confidence - a.confidence;
      }
      return new Date(b.lastReferencedAt).getTime() - new Date(a.lastReferencedAt).getTime();
    })
    .slice(0, 8);
}

const extractJsonObject = (text: string): string | null => {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }
  return text.slice(firstBrace, lastBrace + 1).trim();
};

/**
 * What the extractor reads. `conversation`: a chat, both sides. `report`: the
 * report a scheduled run wrote, alone; nobody spoke, so it holds findings
 * about the user's work and no preferences.
 */
export type AgentMemoryExtractionKind = 'conversation' | 'report';

const CONVERSATION_EXTRACTION_PROMPT =
  'Extract durable memories from the conversation. Return strict JSON only with key "memories". Include only reusable facts, stable preferences, decisions, or context likely to help future conversations. Skip transient chatter. Confidence must be between 0 and 1.';

const REPORT_EXTRACTION_PROMPT =
  'Extract durable memories from a report the assistant wrote for the user on a schedule. Nobody spoke in it: it holds what the assistant found about their work. Return strict JSON only with key "memories". Keep only facts, decisions and context likely to help future conversations: people and what they own, customers, projects, deadlines, open questions. A decision is one people made, as the report states it; the report\'s own suggestions and recommended next steps are not decisions and are not memories. Never extract how reports, briefs or messages should be written (format, tone, length, sections) and never extract preferences: the user stated none here. Skip anything that only says nothing happened or nothing was found, and anything that only matters today. Confidence must be between 0 and 1.';

/** The report a scheduled run wrote: its last assistant message, alone. */
export function scheduledReportOf(
  messages: ReadonlyArray<AgentMemoryConversationMessage>,
): AgentMemoryConversationMessage[] | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    return message.content.trim() ? [{ role: 'assistant', content: message.content }] : null;
  }
  return null;
}

export async function extractAgentMemoriesFromConversation(options: {
  aiService: Pick<VercelAiService, 'generateChatText'>;
  userId: string;
  organizationId: string;
  messages: AgentMemoryConversationMessage[];
  kind?: AgentMemoryExtractionKind;
}): Promise<AgentMemory[]> {
  const { aiService, userId, organizationId } = options;
  const report = options.kind === 'report';
  // The desktop's formatting hint rides on every typed message; it is not
  // something the user said, so it is never read as a memory.
  const messages = options.messages
    .map((message) => ({ ...message, content: withoutAppHint(message.content) }))
    .filter((message) => message.content.length > 0);
  if (messages.length < (report ? 1 : 2)) {
    return [];
  }

  const transcript = messages
    .slice(-12)
    .map((message, index) => `${index + 1}. ${message.role.toUpperCase()}: ${message.content}`)
    .join('\n');

  try {
    const response = await aiService.generateChatText({
      model: DEFAULT_CHAT_MODEL,
      messages: [
        {
          role: 'system',
          content: report ? REPORT_EXTRACTION_PROMPT : CONVERSATION_EXTRACTION_PROMPT,
        },
        {
          role: 'user',
          content: `${report ? 'Report' : 'Conversation transcript'}:\n${transcript}\n\nReturn JSON with shape {"memories": [{"type": "fact|preference|decision|context", "content": string, "source": "conversation|meeting|user_explicit", "confidence": number, "expiresAt"?: string}]}`,
        },
      ],
    });

    const json = extractJsonObject(response);
    if (!json) {
      return [];
    }

    const parsed = AGENT_MEMORY_EXTRACTION_SCHEMA.parse(JSON.parse(json));
    const now = new Date().toISOString();

    // A report has no preferences in it, whatever the model returns, and
    // nothing in it was said by the user.
    const kept = report
      ? parsed.memories.filter((memory) => memory.type !== 'preference')
      : parsed.memories;

    return kept.map((memory) => ({
      id: createId(),
      userId,
      organizationId,
      type: memory.type as AgentMemoryType,
      content: memory.content.trim(),
      source: (report ? 'conversation' : memory.source) as AgentMemorySource,
      confidence: memory.confidence,
      expiresAt: memory.expiresAt,
      createdAt: now,
      lastReferencedAt: now,
    }));
  } catch {
    return [];
  }
}

export function formatAgentUserContext(userContext: AgentMemoryUserContext): string {
  const lines: string[] = [];
  if (userContext.recentTasks.length > 0) {
    lines.push(`recentTasks: ${userContext.recentTasks.join(', ')}`);
  }
  if (userContext.recentMeetings.length > 0) {
    lines.push(`recentMeetings: ${userContext.recentMeetings.join(', ')}`);
  }
  if (userContext.preferredChannels.length > 0) {
    lines.push(`preferredChannels: ${userContext.preferredChannels.join(', ')}`);
  }
  if (userContext.preferredProjects.length > 0) {
    lines.push(`preferredProjects: ${userContext.preferredProjects.join(', ')}`);
  }
  if (userContext.workPatterns.length > 0) {
    lines.push(`workPatterns: ${userContext.workPatterns.join(', ')}`);
  }
  return lines.join('\n');
}
