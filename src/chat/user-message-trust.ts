/**
 * How much of a chat message is the user's own words, which decides how it is
 * cleaned before the model sees it (ChatService.cleanUserMessage).
 *
 * The injection guard is for text that arrives from somewhere else and might
 * pose as an instruction. What the user typed is the instruction, so it is
 * passed as written. Everything this service can't be sure the user typed
 * keeps going through the guard.
 *
 * - `own`: the `message` of a turn typed in a chat. Passed as written.
 * - `user-content`: text the user put into a typed turn some other way (the
 *   text parts: pasted-text cards, attachments the app inlined). The guard's
 *   rules apply; the HTML in it is kept.
 * - `scheduled`: the prompt of a scheduled run. The product's own
 *   instructions pass as written; the schedule's request, which may have been
 *   written by a model or taken from a meeting, goes through the guard.
 * - `untrusted`: everything else, guarded as it always was. A spoken turn
 *   (its text may come from a voice model and carries what was on screen), a
 *   background job (a model wrote its instructions), other unattended runs,
 *   an admin replay, and a message rebuilt from a disambiguation choice.
 */
export type UserMessageTrust = 'own' | 'user-content' | 'scheduled' | 'untrusted';

/** The line of a scheduled run's prompt after which the schedule's own request follows. */
export const SCHEDULED_REQUEST_HEADER = 'Their request:';

/**
 * Prompts the meeting screen sends to chat on the user's behalf when they act
 * on a detected meeting action (ActionDispatcherService). They arrive like a
 * typed message but quote the meeting transcript, where anyone in the meeting
 * may have spoken, so they are not the user's own words.
 */
export const MEETING_MOMENT_PROMPT_PREFIX = 'About this meeting moment — "';
export const MEETING_ACTION_ID_LABEL = 'Meeting action item id: ';

export function carriesMeetingQuote(text: string): boolean {
  return (
    text.trimStart().startsWith(MEETING_MOMENT_PROMPT_PREFIX) ||
    text.includes(MEETING_ACTION_ID_LABEL)
  );
}
