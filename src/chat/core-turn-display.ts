/**
 * What a chat turn shows besides its text: the meeting card and the
 * suggestion chips. The rules differ by routing mode, and both modes are
 * decided here so the difference is in one place and under test.
 */

/**
 * Whether a meeting summary result stays out of the chat as a card.
 *
 * Keyword routing (`intent`): never, as before. Core route: unless the agent
 * passed `showCard: true`, which it does when the user asked for that meeting.
 * A meeting read as background for something else is then text only.
 */
export function hidesMeetingSummaryCard(input: {
  coreRoute: boolean;
  uiResult: Record<string, unknown>;
  toolArgs: Record<string, unknown> | undefined;
}): boolean {
  if (!input.coreRoute) return false;
  if (input.uiResult.type !== 'meeting_summary') return false;
  return input.toolArgs?.showCard !== true;
}

/**
 * Whether the turn ends without suggestion chips.
 *
 * Spoken turns never have them. On the core route chips follow work that was
 * done: after plain conversation (no tool used) the user just talks.
 */
export function skipsFollowUpSuggestions(input: {
  coreRoute: boolean;
  spoken: boolean;
  toolCallCount: number;
}): boolean {
  if (input.spoken) return true;
  return input.coreRoute && input.toolCallCount === 0;
}
