/**
 * Decides, for a turn on the core route, whether to spend a model call on
 * looking for something to remember.
 *
 * Memories come from both sides of the conversation: what the user says, and
 * what the assistant found and told them (a decision it read out of a
 * meeting, who owns what). So the gate reads this turn's exchange, the
 * user's message and the assistant's reply, with the same word list the
 * intent-mode gate uses.
 *
 * What it leaves out is the rest of the twelve-message window. The
 * intent-mode gate reads all twelve on every turn, so one answer containing
 * "always" or "meeting" triggers an extraction again on each of the next
 * turns, over the same messages. Here each exchange gets its look once, when
 * it happens; the extraction itself still receives the twelve for context.
 *
 * It errs towards looking: a miss means something is not remembered, a
 * false hit costs one small model call.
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

/**
 * A message without the formatting hint the desktop app appends to every
 * typed message. The hint is the app's, not the user's: read as part of what
 * they said, it was saved as their preference.
 */
export function withoutAppHint(message: string): string {
  return message.replace(ASSISTANT_HINT, '').trim();
}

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

/** The intent-mode gate's word list, applied here to one exchange instead of twelve messages. */
const EXCHANGE_WORDS =
  /\b(prefer|usually|always|never|decided|decision|task|project|channel|deploy|meeting|owner|assignee)\b/i;
const EXCHANGE_MIN_LENGTH = 120;

/**
 * The gate for a turn: its exchange is the last user message and whatever
 * the assistant said after it.
 */
export function turnMayHoldMemory(
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>,
): boolean {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex === -1) return false;

  const userWords = userWordsOf(messages[lastUserIndex].content);
  if (userMessageMayHoldMemory(userWords)) return true;

  const reply = messages
    .slice(lastUserIndex + 1)
    .map((message) => message.content)
    .join('\n');
  const exchange = `${userWords}\n${reply}`;
  return exchange.length >= EXCHANGE_MIN_LENGTH && EXCHANGE_WORDS.test(exchange);
}
