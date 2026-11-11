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
 * - `chat`: a turn typed in a chat. The whole message is the user's.
 * - `spoken`: what the user said, followed by the app's note about their
 *   screen. The note holds text from whatever was in front of them.
 * - `scheduled`: the product's instructions for a scheduled run, followed by
 *   the schedule's own request, which a model or a meeting action may have
 *   written.
 * - `guarded`: a background job or another unattended run. Nobody sent it.
 */
export type ChatMessageKind = 'chat' | 'spoken' | 'scheduled' | 'guarded';

/** The line of a scheduled run's prompt after which the schedule's own request follows. */
export const SCHEDULED_REQUEST_HEADER = 'Their request:';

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

/**
 * `blockedInFull` says whether the full rules, applied to the whole message,
 * would refuse it. A message is only split into parts when they would not:
 * the parts are scored one by one, and two weak signals in different parts
 * must still add up to a refusal, as they do for the message as a whole.
 */
export function cleanChatMessage(
  text: string,
  kind: ChatMessageKind,
  clean: CleanText,
  blockedInFull: (text: string) => boolean = () => false,
): string {
  if ((kind === 'spoken' || kind === 'scheduled') && blockedInFull(text)) {
    return clean(text, false);
  }
  switch (kind) {
    case 'chat':
      return clean(text, true);
    case 'spoken': {
      const noteAt = text.indexOf(SPOKEN_SCREEN_NOTE_HEADER);
      if (noteAt === -1) return clean(text, true);
      const said = clean(text.slice(0, noteAt), true);
      const seen = clean(
        text.slice(noteAt + SPOKEN_SCREEN_NOTE_HEADER.length),
        false,
        'screen_note',
      );
      return [said, '', SPOKEN_SCREEN_NOTE_HEADER, seen].join('\n').trim();
    }
    case 'scheduled': {
      const marker = `\n${SCHEDULED_REQUEST_HEADER}\n`;
      const requestAt = text.indexOf(marker);
      // Without the header there is no telling the two apart.
      if (requestAt === -1) return clean(text, false);
      const head = text.slice(0, requestAt);
      // Cleaning trims; the blank line before the header is part of the prompt.
      const instructions = clean(head, true) + (head.match(/\s*$/)?.[0] ?? '');
      const request = clean(text.slice(requestAt + marker.length), false, 'schedule_request');
      return `${instructions}\n${SCHEDULED_REQUEST_HEADER}\n${request}`;
    }
    default:
      return clean(text, false);
  }
}
