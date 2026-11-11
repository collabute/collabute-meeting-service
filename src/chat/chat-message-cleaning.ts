/**
 * Which injection-guard rules each part of a chat message gets.
 *
 * A message a user sent is checked with the rules for a user's chat message
 * (InjectionCheckOptions.userMessage): still guarded, but ordinary wording
 * such as "run the tests and tell me which function fails" and pasted HTML
 * are left alone. Text that comes from somewhere else keeps the full rules,
 * also when it travels inside the same message.
 */
import { SPOKEN_SCREEN_NOTE_HEADER } from './voice-turn.helpers';

/**
 * - `chat`: a turn typed in a chat. The whole message gets the rules for a
 *   user's message.
 * - `spoken`: what the user said, followed by the app's note about their
 *   screen. What was said gets the rules for a user's message; the note
 *   holds text from whatever was in front of them and gets the full rules.
 * - `scheduled`: the prompt of a scheduled run. Full rules, with one signal
 *   that has always refused such a prompt kept as a refusal (see below).
 * - `guarded`: a background job or another unattended run. Full rules.
 */
export type ChatMessageKind = 'chat' | 'spoken' | 'scheduled' | 'guarded';

/** What the guard puts in place of a text it refuses. */
export const REFUSED_TEXT = '[redacted suspicious content due to prompt-injection risk]';

/** At or above this the guard refuses a text or returns it rewritten. */
const HIGH_CONFIDENCE = 0.7;

export function chatMessageKind(
  run: {
    spoken?: boolean;
    backgroundJobId?: string | null;
    unattended?: boolean;
    scheduledRun?: unknown;
  } = {},
): ChatMessageKind {
  if (run.backgroundJobId) return 'guarded';
  if (run.scheduledRun) return 'scheduled';
  if (run.unattended) return 'guarded';
  return run.spoken ? 'spoken' : 'chat';
}

/**
 * Cleans one piece of text. `userMessage` picks the rules; `part` names a
 * piece of the message other than the user's own words, for the logs.
 */
export type CleanText = (text: string, userMessage: boolean, part?: string) => string;

/** What the full rules find in a text. */
export type InspectText = (text: string) => { confidence: number; detectedPatterns: string[] };

export function cleanChatMessage(
  text: string,
  kind: ChatMessageKind,
  clean: CleanText,
  inspect: InspectText,
): string {
  switch (kind) {
    case 'chat':
      return clean(text, true);
    case 'spoken': {
      const noteAt = text.indexOf(SPOKEN_SCREEN_NOTE_HEADER);
      if (noteAt === -1) return clean(text, true);
      // The two parts are scored one by one, so weak signals in each would no
      // longer add up. When the message as a whole scores high it is handled
      // as it always was, in one piece with the full rules.
      if (inspect(text).confidence >= HIGH_CONFIDENCE) return clean(text, false);
      const said = clean(text.slice(0, noteAt), true);
      const seen = clean(
        text.slice(noteAt + SPOKEN_SCREEN_NOTE_HEADER.length),
        false,
        'screen_note',
      );
      return [said, '', SPOKEN_SCREEN_NOTE_HEADER, seen].join('\n').trim();
    }
    case 'scheduled':
      // The product's instructions for a scheduled run used to trip the guard
      // themselves, which added to the score of every such prompt: a disguised
      // role switch anywhere in it, too weak to refuse a text on its own, was
      // enough. The instructions no longer trip it; that refusal stays.
      return inspect(text).detectedPatterns.includes('obfuscated_role_switch')
        ? REFUSED_TEXT
        : clean(text, false);
    default:
      return clean(text, false);
  }
}
