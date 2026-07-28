import { z } from 'zod';
import type { OpenRouterService } from '../ai';
import { DEFAULT_CHAT_MODEL } from '../common/constants';

export interface ConversationSummaryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ConversationSummary {
  topics: string[];
  decisions: string[];
  actionItems: string[];
  entities: {
    tasks: Array<{ key: string; title: string; status: string }>;
    meetings: Array<{ id: string; title: string; date: string }>;
    people: Array<{ name: string; role: string }>;
    projects: Array<{ name: string; id: string }>;
  };
  turnCount: number;
}

export const CONVERSATION_SUMMARY_KEY_PREFIX = 'chat:summary:';
export const CONVERSATION_SUMMARY_TTL_SECONDS = 24 * 60 * 60;
export const SUMMARY_TRIGGER_MESSAGE_COUNT = 20;
export const SUMMARY_RECENT_VERBATIM_COUNT = 10;

const SummaryEntitySchema = z.object({
  key: z.string().default(''),
  title: z.string().default(''),
  status: z.string().default(''),
});

const MeetingEntitySchema = z.object({
  id: z.string().default(''),
  title: z.string().default(''),
  date: z.string().default(''),
});

const PersonEntitySchema = z.object({
  name: z.string().default(''),
  role: z.string().default(''),
});

const ProjectEntitySchema = z.object({
  name: z.string().default(''),
  id: z.string().default(''),
});

const ConversationSummarySchema = z.object({
  topics: z.array(z.string()).default([]),
  decisions: z.array(z.string()).default([]),
  actionItems: z.array(z.string()).default([]),
  entities: z
    .object({
      tasks: z.array(SummaryEntitySchema).default([]),
      meetings: z.array(MeetingEntitySchema).default([]),
      people: z.array(PersonEntitySchema).default([]),
      projects: z.array(ProjectEntitySchema).default([]),
    })
    .default({ tasks: [], meetings: [], people: [], projects: [] }),
  turnCount: z.number().int().nonnegative().default(0),
});

const PROTECTED_SUMMARY_PATTERNS = [
  /select a vercel project/i,
  /use (?:build|runtime) logs for this request/i,
  /requires confirmation/i,
  /action cancelled by user/i,
  /confirmation service unavailable/i,
  /please choose from the available options/i,
  /pending action/i,
  /disambiguation/i,
];

const clampList = (items: string[], maxItems = 10): string[] => {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(trimmed);
    if (normalized.length >= maxItems) {
      break;
    }
  }

  return normalized;
};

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

const mergeEntityList = <T extends Record<string, string>>(
  existing: T[],
  next: T[],
  keySelector: (value: T) => string,
  maxItems = 8,
): T[] => {
  const merged = [...existing, ...next];
  const seen = new Set<string>();
  const result: T[] = [];

  for (const item of merged) {
    const key = keySelector(item).trim().toLowerCase();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(item);
    if (result.length >= maxItems) {
      break;
    }
  }

  return result;
};

const extractFallbackTopics = (messages: ConversationSummaryMessage[]): string[] => {
  const combined = messages.map((message) => message.content.toLowerCase()).join('\n');
  const topics: string[] = [];
  const addTopic = (topic: string) => {
    if (!topics.includes(topic)) {
      topics.push(topic);
    }
  };

  const patterns: Array<[string, RegExp]> = [
    ['task', /\btask|tasks|todo|issue|issues\b/],
    ['meeting', /\bmeeting|meetings|summary|recap\b/],
    ['slack', /\bslack|channel|thread|#\w+/],
    ['vercel', /\bvercel|deployment|runtime|build\b/],
    ['notion', /\bnotion\b/],
    ['calendar', /\bcalendar|schedule|event\b/],
    ['jira', /\bjira\b/],
    ['linear', /\blinear\b/],
    ['insights', /\bfeedback|customer|recommendation\b/],
  ];

  for (const [topic, pattern] of patterns) {
    if (pattern.test(combined)) {
      addTopic(topic);
    }
  }

  const taskKeys = combined.match(/\b[a-z][a-z0-9]+-\d+\b/gi) ?? [];
  for (const key of taskKeys) {
    addTopic(key.toUpperCase());
  }

  return topics.slice(0, 10);
};

const buildFallbackSummary = (
  messages: ConversationSummaryMessage[],
  existingSummary?: ConversationSummary | null,
): ConversationSummary => {
  const userMessages = messages.filter((message) => message.role === 'user').map((message) => message.content.trim());
  const assistantMessages = messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content.trim());

  const decisionCandidates = assistantMessages.filter((message) => /\b(decided|decision|agreed|will|should)\b/i.test(message));
  const actionCandidates = userMessages.filter((message) => /\b(create|assign|update|mark|send|reply|check|show)\b/i.test(message));

  const taskKeys = messages.flatMap((message) => message.content.match(/\b([A-Z][A-Z0-9]+-\d+)\b/g) ?? []);
  const projectNames = messages.flatMap((message) => message.content.match(/\b(?:project|deployment(?:s)? for)\s+([A-Za-z0-9._-]+)/gi) ?? []);

  return {
    topics: clampList([...(existingSummary?.topics ?? []), ...extractFallbackTopics(messages)]),
    decisions: clampList([...(existingSummary?.decisions ?? []), ...decisionCandidates.slice(0, 5)]),
    actionItems: clampList([...(existingSummary?.actionItems ?? []), ...actionCandidates.slice(0, 5)]),
    entities: {
      tasks: mergeEntityList(
        existingSummary?.entities.tasks ?? [],
        taskKeys.map((key) => ({ key, title: '', status: '' })),
        (item) => item.key,
      ),
      meetings: existingSummary?.entities.meetings ?? [],
      people: existingSummary?.entities.people ?? [],
      projects: mergeEntityList(
        existingSummary?.entities.projects ?? [],
        projectNames.map((name) => ({ name: name.replace(/^(project|deployments? for)\s+/i, ''), id: '' })),
        (item) => item.name,
      ),
    },
    turnCount: (existingSummary?.turnCount ?? 0) + messages.length,
  };
};

export function shouldExcludeFromSummary(message: ConversationSummaryMessage): boolean {
  return PROTECTED_SUMMARY_PATTERNS.some((pattern) => pattern.test(message.content));
}

export function splitHistoryForSummary(messages: ConversationSummaryMessage[]): {
  messagesToSummarize: ConversationSummaryMessage[];
  verbatimMessages: ConversationSummaryMessage[];
} {
  if (messages.length <= SUMMARY_TRIGGER_MESSAGE_COUNT) {
    return {
      messagesToSummarize: [],
      verbatimMessages: messages,
    };
  }

  const cutoffIndex = Math.max(messages.length - SUMMARY_RECENT_VERBATIM_COUNT, 0);
  const olderMessages = messages.slice(0, cutoffIndex);
  const recentMessages = messages.slice(cutoffIndex);

  const protectedMessages: ConversationSummaryMessage[] = [];
  const messagesToSummarize: ConversationSummaryMessage[] = [];

  for (const message of olderMessages) {
    if (shouldExcludeFromSummary(message)) {
      protectedMessages.push(message);
    } else {
      messagesToSummarize.push(message);
    }
  }

  return {
    messagesToSummarize,
    verbatimMessages: [...protectedMessages, ...recentMessages],
  };
}

export function formatConversationSummaryForPrompt(summary: ConversationSummary | null): string | null {
  if (!summary) {
    return null;
  }

  const sections: string[] = ['## Previous Conversation Summary'];

  if (summary.topics.length > 0) {
    sections.push(`- Topics: ${summary.topics.join(', ')}`);
  }
  if (summary.decisions.length > 0) {
    sections.push(`- Decisions: ${summary.decisions.join(' | ')}`);
  }
  if (summary.actionItems.length > 0) {
    sections.push(`- Action items: ${summary.actionItems.join(' | ')}`);
  }

  const entityLines: string[] = [];
  if (summary.entities.tasks.length > 0) {
    entityLines.push(
      `Tasks: ${summary.entities.tasks
        .map((task) => [task.key, task.title, task.status].filter(Boolean).join(' - '))
        .join('; ')}`,
    );
  }
  if (summary.entities.meetings.length > 0) {
    entityLines.push(
      `Meetings: ${summary.entities.meetings
        .map((meeting) => [meeting.title, meeting.date || meeting.id].filter(Boolean).join(' - '))
        .join('; ')}`,
    );
  }
  if (summary.entities.people.length > 0) {
    entityLines.push(
      `People: ${summary.entities.people
        .map((person) => [person.name, person.role].filter(Boolean).join(' - '))
        .join('; ')}`,
    );
  }
  if (summary.entities.projects.length > 0) {
    entityLines.push(
      `Projects: ${summary.entities.projects
        .map((project) => [project.name, project.id].filter(Boolean).join(' - '))
        .join('; ')}`,
    );
  }

  if (entityLines.length > 0) {
    sections.push(`- Entities: ${entityLines.join(' | ')}`);
  }

  sections.push(`- Summarized turns: ${summary.turnCount}`);

  return sections.join('\n');
}

export async function summarizeHistory(options: {
  messages: ConversationSummaryMessage[];
  aiService: Pick<OpenRouterService, 'generateChatText'>;
  existingSummary?: ConversationSummary | null;
}): Promise<ConversationSummary> {
  const { messages, aiService, existingSummary } = options;

  if (messages.length === 0) {
    return existingSummary ?? buildFallbackSummary(messages, existingSummary);
  }

  const transcript = messages
    .map((message, index) => `${index + 1}. ${message.role.toUpperCase()}: ${message.content}`)
    .join('\n');

  const existingSummaryText = existingSummary
    ? JSON.stringify(existingSummary, null, 2)
    : 'null';

  try {
    const response = await aiService.generateChatText({
      model: DEFAULT_CHAT_MODEL,
      messages: [
        {
          role: 'system',
          content:
            'Summarize older conversation turns into strict JSON only. Preserve concrete identifiers like task keys, project names, meeting titles, and dates. Never invent facts. Output valid JSON with keys: topics, decisions, actionItems, entities, turnCount.',
        },
        {
          role: 'user',
          content: `Existing summary JSON:\n${existingSummaryText}\n\nNew turns to summarize:\n${transcript}\n\nReturn a single merged JSON object. Use empty arrays when unknown.`,
        },
      ],
    });

    const extracted = extractJsonObject(response);
    if (!extracted) {
      return buildFallbackSummary(messages, existingSummary);
    }

    const parsed = ConversationSummarySchema.parse(JSON.parse(extracted));
    return {
      topics: clampList(parsed.topics),
      decisions: clampList(parsed.decisions),
      actionItems: clampList(parsed.actionItems),
      entities: {
        tasks: mergeEntityList(existingSummary?.entities.tasks ?? [], parsed.entities.tasks, (item) => item.key),
        meetings: mergeEntityList(existingSummary?.entities.meetings ?? [], parsed.entities.meetings, (item) => item.id || item.title),
        people: mergeEntityList(existingSummary?.entities.people ?? [], parsed.entities.people, (item) => item.name),
        projects: mergeEntityList(existingSummary?.entities.projects ?? [], parsed.entities.projects, (item) => item.id || item.name),
      },
      turnCount: Math.max(parsed.turnCount, (existingSummary?.turnCount ?? 0) + messages.length),
    };
  } catch {
    return buildFallbackSummary(messages, existingSummary);
  }
}
