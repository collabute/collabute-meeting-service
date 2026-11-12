import { generateText, Output } from 'ai';
import { z } from 'zod';
import { FAST_REASONING_OPTIONS, OPENROUTER_CHAT_MODEL } from '../ai/openrouter-provider';

export const FOLLOW_UP_SUGGESTION_MAX_CHARS = 48;
export const FOLLOW_UP_SUGGESTION_MIN = 2;
export const FOLLOW_UP_SUGGESTION_MAX = 3;
export const FOLLOW_UP_GENERATION_TIMEOUT_MS = 30_000;

export const FollowUpSuggestionsSchema = z.object({
  suggestions: z
    .array(z.string().trim().min(1).max(FOLLOW_UP_SUGGESTION_MAX_CHARS))
    .min(FOLLOW_UP_SUGGESTION_MIN)
    .max(FOLLOW_UP_SUGGESTION_MAX),
});

export function isSubstantiveFollowUpSource(assistantReply: string): boolean {
  return assistantReply.trim().split(/\s+/).filter(Boolean).length >= 12;
}

/**
 * Collabute can send Slack messages but can't read Slack (the Slack read tools
 * were retired with the communication service). A chip like "Check Slack for
 * decisions" would only get "I can't read Slack", so drop any Slack chip that
 * isn't about sending.
 */
export function isUnsupportedFollowUp(suggestion: string): boolean {
  const text = suggestion.toLowerCase();
  if (!/\bslack\b/.test(text)) return false;
  return !/\b(send|post|message|dm|share|notify|tell|ping)\b/.test(text);
}

export function normalizeFollowUpSuggestions(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return [];
  }

  const raw = (input as { suggestions?: unknown }).suggestions;
  if (!Array.isArray(raw)) {
    return [];
  }

  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.replace(/\s+/g, ' ').trim().slice(0, FOLLOW_UP_SUGGESTION_MAX_CHARS);
    if (!text || seen.has(text.toLowerCase()) || isUnsupportedFollowUp(text)) continue;
    seen.add(text.toLowerCase());
    cleaned.push(text);
    if (cleaned.length === FOLLOW_UP_SUGGESTION_MAX) break;
  }

  return cleaned.length >= FOLLOW_UP_SUGGESTION_MIN ? cleaned : [];
}

export function buildFollowUpSuggestionsPrompt(
  assistantReply: string,
  userMessage?: string,
  options: { plainWords?: boolean } = {},
): string {
  const userLine = userMessage?.trim()
    ? `User asked:\n${userMessage.trim().slice(0, 800)}\n\n`
    : '';

  return `${userLine}Assistant replied:
${assistantReply.trim().slice(0, 2_000)}

Write ${FOLLOW_UP_SUGGESTION_MIN}–${FOLLOW_UP_SUGGESTION_MAX} short follow-up messages the user would tap to send next.
Rules:
- First-person, as if the user is typing
- Max ${FOLLOW_UP_SUGGESTION_MAX_CHARS} characters each
- No blanks, placeholders, or questions that need typing
- Continue this conversation; do not restate the last answer
- Only things Collabute can do: meetings, calendar, Linear, Notion, GitHub, Vercel, PostHog, ${
    options.plainWords ? "the company's saved knowledge" : 'the company brain'
  }, the web, documents, and sending a Slack message
- Never suggest reading, searching, checking or summarizing Slack; Collabute can't read Slack${
    options.plainWords
      ? `
- Word them the way a person talks to an assistant. Never name the app's parts ("company brain", "workspace", "context")`
      : ''
  }`;
}

export async function generateFollowUpSuggestions(params: {
  assistantReply: string;
  userMessage?: string;
  model: Parameters<typeof generateText>[0]['model'];
  abortSignal?: AbortSignal;
  onError?: (error: unknown) => void;
  /** Core route: suggestions in everyday words, with no names of the app's parts. */
  plainWords?: boolean;
}): Promise<string[]> {
  const assistantReply = params.assistantReply.trim();
  if (!isSubstantiveFollowUpSource(assistantReply)) {
    return [];
  }

  try {
    const timeout = AbortSignal.timeout(FOLLOW_UP_GENERATION_TIMEOUT_MS);
    const abortSignal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, timeout])
      : timeout;

    const { output } = await generateText({
      model: params.model,
      messages: [
        {
          role: 'user',
          content: buildFollowUpSuggestionsPrompt(assistantReply, params.userMessage, {
            plainWords: params.plainWords,
          }),
        },
      ],
      output: Output.object({ schema: FollowUpSuggestionsSchema }),
      providerOptions: FAST_REASONING_OPTIONS,
      abortSignal,
    });

    return normalizeFollowUpSuggestions(output);
  } catch (error) {
    params.onError?.(error);
    return [];
  }
}

export const FOLLOW_UP_SUGGESTIONS_MODEL = OPENROUTER_CHAT_MODEL;
