/**
 * Decides, for a turn on the core route, whether to spend a model call on
 * looking for something to remember.
 *
 * The intent-mode gate reads the last twelve messages, the assistant's
 * included, for words like "always", "task" or "meeting". An answer that
 * happens to say "never" then triggers an extraction, and so does every
 * later turn while that answer is among the twelve. Here only what the user
 * said in this turn counts, and only when it reads like something that stays
 * true: a preference, a standing instruction, a decision, who owns what.
 *
 * It errs towards looking: a miss means something the user told us is not
 * remembered, a false hit costs one small model call.
 */
const DURABLE_STATEMENT =
  /\b(?:prefer\w*|always|never|from now on|going forward|in (?:the )?future|remember(?: that)?|don(?:'|’)t forget|stop (?:using|doing|sending|adding|writing)|don(?:'|’)t (?:use|add|send|call|include|write)|no more|keep (?:it|them|replies|answers|responses|things)\b|decided|decision|agreed|we use|i use|we chose|owner|owns|assignee|responsible for|my (?:role|team|manager|boss|time ?zone|name)|call me)\b/i;

/** Said in a way that leaves no doubt it is meant to last, even as a question. */
const STANDING_INSTRUCTION = /\b(?:from now on|going forward|in (?:the )?future|remember that)\b/i;

const LATIN_LETTERS = /[A-Za-z]/g;
const OTHER_LETTERS = /[^\P{L}A-Za-z]/gu;

/** The note the Mac app adds to a spoken message about what was on screen. */
const SCREEN_NOTE = /\n\s*\[Spoken request\.[\s\S]*$/;
const ASSISTANT_HINT = /\[assistant_hint\][\s\S]*?\[\/assistant_hint\]/gi;

/** What the user themselves said: the message without what the app attached to it. */
export function userWordsOf(message: string): string {
  return message.replace(ASSISTANT_HINT, '').replace(SCREEN_NOTE, '').trim();
}

export function userMessageMayHoldMemory(message: string): boolean {
  const words = userWordsOf(message);
  // "ok", "thanks", "always?" carry nothing to keep.
  if (words.length < 10) return false;

  // The word list is English. A message mostly in another script can't be
  // read this way, so any statement of some length is worth a look.
  const latin = words.match(LATIN_LETTERS)?.length ?? 0;
  const other = words.match(OTHER_LETTERS)?.length ?? 0;
  const question = /[?؟]\s*$/.test(words);
  if (other > latin) return !question && words.length >= 30;

  // A question is asking, not telling, unless it is phrased as a standing instruction.
  if (question && !STANDING_INSTRUCTION.test(words)) return false;
  return DURABLE_STATEMENT.test(words);
}

/** The gate for a turn: its latest user message, if there is one. */
export function turnMayHoldMemory(
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>,
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return userMessageMayHoldMemory(message.content);
  }
  return false;
}
