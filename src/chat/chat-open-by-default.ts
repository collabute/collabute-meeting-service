import { FAST_CLASSIFY_MODEL } from '../common/constants';
import type { ChatService } from './chat.service';

/**
 * Whether a tool result card should open expanded: a summary of the result
 * and a small classifier call. Split out of ChatService; nothing calls
 * decideOpenByDefault today.
 */

export function summarizeToolResultForOpenDecision(result: unknown): string {
  if (Array.isArray(result)) {
    const titles = extractTitles(result, 'title');
    return JSON.stringify({ type: 'array', count: result.length, titles });
  }

  if (!result || typeof result !== 'object') {
    return JSON.stringify({ type: 'none' });
  }

  const record = result as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : 'unknown';
  const summary: Record<string, unknown> = { type };

  const meetings = extractArray(record.meetings);
  if (meetings) {
    summary.count = meetings.length;
    summary.titles = extractTitles(meetings, 'title');
    return JSON.stringify(summary);
  }

  const events = extractArray(record.events);
  if (events) {
    summary.count = events.length;
    summary.titles = extractTitles(events, 'title');
    return JSON.stringify(summary);
  }

  const suggestions = extractArray(record.suggestions);
  if (suggestions) {
    summary.count = suggestions.length;
    summary.titles = extractTitles(suggestions, 'title');
    return JSON.stringify(summary);
  }

  const results = extractArray(record.results);
  if (results) {
    summary.count = results.length;
    summary.titles = extractTitles(results, 'title');
    return JSON.stringify(summary);
  }

  if (type === 'meeting_summary') {
    const meeting = record.meeting as Record<string, unknown> | undefined;
    const title = typeof meeting?.title === 'string' ? meeting.title : undefined;
    const brief = typeof meeting?.brief === 'string' ? meeting.brief : undefined;
    summary.title = title;
    summary.brief = brief ? firstMeaningfulLine(brief) : undefined;
    return JSON.stringify(summary);
  }

  if (type === 'connect_prompt') {
    summary.notConnected = record.notConnected === true;
    summary.integrationType =
      typeof record.integrationType === 'string' ? record.integrationType : undefined;
    summary.integrationName =
      typeof record.integrationName === 'string' ? record.integrationName : undefined;
    summary.reason = typeof record.reason === 'string' ? record.reason : undefined;
    return JSON.stringify(summary);
  }

  if (type === 'calendar_events') {
    summary.notConnected = record.notConnected === true;
    return JSON.stringify(summary);
  }

  return JSON.stringify(summary);
}

export function extractArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

export function extractTitles(items: unknown[], key: string): string[] {
  const titles: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const title = record[key];
    if (typeof title === 'string' && title.trim()) {
      titles.push(title.trim());
    }
    if (titles.length >= 3) break;
  }
  return titles;
}

export function firstMeaningfulLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[0] ?? '';
}

export async function decideOpenByDefault(
  svc: ChatService,
  params: {
    message: string;
    toolName: string;
    resultSummary: string;
  },
): Promise<boolean> {
  const prompt = `You decide whether a tool result should be expanded by default in the UI.
Return JSON only: {"openByDefault": true|false}.
Rules:
- true only if the tool result is the primary/expected answer to the user's request.
- false if the assistant's text response is sufficient or the tool result is supplemental.
- If unsure, return false.

User message: "${params.message}"
Tool name: "${params.toolName}"
Result summary: ${params.resultSummary}`;

  try {
    const response = await svc.aiService.generateChatText({
      model: FAST_CLASSIFY_MODEL,
      messages: [{ role: 'user', content: prompt }],
    });

    const trimmed = response.trim();
    const jsonMatch =
      trimmed.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/) || trimmed.match(/(\{[\s\S]*\})/);
    const jsonStr = jsonMatch ? jsonMatch[1] : trimmed;
    const parsed = JSON.parse(jsonStr) as { openByDefault?: boolean };
    return parsed.openByDefault === true;
  } catch (error) {
    svc.logger.warn(`openByDefault classifier failed: ${error}, defaulting to false`);
    return false;
  }
}
