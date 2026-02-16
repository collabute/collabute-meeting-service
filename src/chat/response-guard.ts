import type { ToolCallData } from '../context-graph';

const GENERIC_RESPONSE_PATTERNS = [
  /need more context/i,
  /be more specific/i,
  /could you clarify/i,
  /i didn'?t understand/i,
  /not sure what you mean/i,
  /can you elaborate/i,
];

const SERVICE_ERROR_RESPONSE =
  "I'm having trouble connecting to some services right now. Please try again in a moment.";

const DEFAULT_GENERIC_RESPONSE =
  "I found some information but need more context. Could you be more specific about what you'd like to know?";

const extractFirstMeaningfulLine = (text: string): string => {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (!line.startsWith('#')) {
      return line;
    }
  }

  return lines[0] ?? '';
};

const extractMeetingSummaries = (
  toolCalls: ToolCallData[],
): Array<{ title: string; summary: string }> => {
  const summaries: Array<{ title: string; summary: string }> = [];

  for (const toolCall of toolCalls) {
    const result = toolCall.result;
    if (!result || typeof result !== 'object') continue;
    if (result.type !== 'meeting_summary') continue;

    const meeting = result.meeting as { title?: unknown; brief?: unknown };
    const title =
      typeof meeting?.title === 'string' ? meeting.title.trim() : '';
    const brief =
      typeof meeting?.brief === 'string'
        ? extractFirstMeaningfulLine(meeting.brief)
        : '';

    if (title && brief) {
      summaries.push({ title, summary: brief });
    }
  }

  return summaries;
};

const extractRecentMeetingTitles = (toolCalls: ToolCallData[]): string[] => {
  const titles: string[] = [];

  for (const toolCall of toolCalls) {
    const result = toolCall.result;
    if (!result || typeof result !== 'object') continue;
    if (result.type !== 'meetings') continue;

    const meetings = result.meetings as Array<{ title?: unknown }> | undefined;
    if (!Array.isArray(meetings)) continue;

    for (const meeting of meetings) {
      const title =
        typeof meeting?.title === 'string' ? meeting.title.trim() : '';
      if (title) {
        titles.push(title);
      }
    }
  }

  return titles;
};

export const isGenericResponse = (response: string): boolean => {
  const trimmed = response.trim();
  if (!trimmed) return true;

  return GENERIC_RESPONSE_PATTERNS.some((pattern) => pattern.test(trimmed));
};

export const buildToolSummary = (toolCalls: ToolCallData[]): string | null => {
  const summaries = extractMeetingSummaries(toolCalls);
  if (summaries.length > 0) {
    const lines = summaries
      .slice(0, 3)
      .map((summary) => `- ${summary.title}: ${summary.summary}`);
    return `Here's a quick recap of your recent meetings:\n${lines.join('\n')}`;
  }

  const recentTitles = extractRecentMeetingTitles(toolCalls);
  if (recentTitles.length > 0) {
    const lines = recentTitles.slice(0, 5).map((title) => `- ${title}`);
    return `Here are your most recent meetings:\n${lines.join('\n')}`;
  }

  return null;
};

export const buildFallbackResponse = (
  toolCalls: ToolCallData[],
  allToolsFailed: boolean,
): string => {
  const summary = buildToolSummary(toolCalls);
  if (summary) return summary;

  if (allToolsFailed) {
    return SERVICE_ERROR_RESPONSE;
  }

  return DEFAULT_GENERIC_RESPONSE;
};
