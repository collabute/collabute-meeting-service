import { createHash } from 'crypto';
import { z } from 'zod';
import type { FlowMessageOutcome, InboxClient } from '../common/clients/inbox.client';
import type { WebSocketService } from '../websocket/websocket.service';

/**
 * notifyUser: Flow leaves the current user a message in Activity › Inbox.
 * It only writes to the user's own inbox, so it runs without prepare +
 * confirm, behind a per-run cap, a duplicate check and a per-user rate limit
 * (tool-ratelimit.ts).
 */
export const NOTIFY_USER_TOOL_NAME = 'notifyUser';

export const NOTIFY_USER_TITLE_MAX = 120;
export const NOTIFY_USER_BODY_MAX = 2000;

export const NOTIFY_USER_DESCRIPTION =
  "Leave the user a message in their Collabute inbox (Activity › Inbox). It goes to this user only and is sent immediately: it can't wait for a time or an event, so never use it for a reminder at a later time (use prepareCreateSchedule for that). " +
  'Use it when you finished something they asked to hear about, are blocked, need their input, or found something important. ' +
  'Never use it for progress updates. Keep the title short and specific, e.g. "Q3 churn report is ready".';

export const notifyUserInputSchema = z.object({
  title: z
    .string()
    .describe(`Short, specific headline in the user's language, at most ${NOTIFY_USER_TITLE_MAX} characters.`),
  body: z
    .string()
    .optional()
    .describe(`Optional detail: the result, the question, or what they need to do. At most ${NOTIFY_USER_BODY_MAX} characters.`),
  actionUrl: z
    .string()
    .optional()
    .describe(
      'Optional page in the Collabute app the item opens: /, /home, /meetings, /meetings/<id>, /settings, ' +
        '/dictation, /inbox, /activity, /activity/jobs, /activity/inbox, /activity/scheduled, /chat/<id>, ' +
        '/schedules, /schedules/<id>, or collabute://open. Web links are not allowed.',
    ),
  priority: z
    .enum(['normal', 'high'])
    .optional()
    .describe('high only when they need to act soon. Defaults to normal.'),
});

export type NotifyUserArgs = z.infer<typeof notifyUserInputSchema>;

export interface NotifyUserInput {
  title: string;
  description?: string;
  actionUrl?: string;
  priority: 'normal' | 'high';
}

/** IDs in app paths: the desktop opens at most 128 of these characters. */
const ID = '[A-Za-z0-9_-]{1,128}';

/**
 * App paths the desktop opens for an agent message (its agent-message-route),
 * without query or hash.
 */
const APP_PATHS: RegExp[] = [
  /^\/(?:home)?$/,
  new RegExp(`^/meetings(?:/${ID})?$`),
  /^\/settings$/,
  /^\/dictation$/,
  /^\/inbox$/,
  /^\/activity(?:\/(?:jobs|inbox|scheduled))?$/,
  new RegExp(`^/chat/${ID}$`),
  new RegExp(`^/schedules(?:/${ID})?$`),
];

/**
 * Deep links that bring the desktop app forward. Nothing in meeting-service's
 * config says which build it serves (DESKTOP_APP_SCHEME is `collabute` on DEV
 * too), so both the release and the DEV scheme are accepted.
 */
const OPEN_APP_LINKS = new Set(['collabute://open', 'collabute-dev://open']);

/**
 * Where a Flow message may link: Collabute app pages only. Jobs and scheduled
 * runs read email, calendars and web pages, so a web link could come from
 * whoever wrote them.
 */
export function isAllowedActionUrl(value: string): boolean {
  if (/\s/.test(value)) return false;
  if (value.startsWith('/')) return APP_PATHS.some((pattern) => pattern.test(value));
  return OPEN_APP_LINKS.has(value);
}

export function validateNotifyUserArgs(
  args: unknown,
): { ok: true; input: NotifyUserInput } | { ok: false; error: string } {
  const raw = (args ?? {}) as Record<string, unknown>;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) return { ok: false, error: 'title is required.' };
  if (title.length > NOTIFY_USER_TITLE_MAX) {
    return { ok: false, error: `title must be at most ${NOTIFY_USER_TITLE_MAX} characters.` };
  }

  let description: string | undefined;
  if (raw.body !== undefined && raw.body !== null) {
    if (typeof raw.body !== 'string') return { ok: false, error: 'body must be text.' };
    description = raw.body.trim() || undefined;
    if (description && description.length > NOTIFY_USER_BODY_MAX) {
      return { ok: false, error: `body must be at most ${NOTIFY_USER_BODY_MAX} characters.` };
    }
  }

  let actionUrl: string | undefined;
  if (raw.actionUrl !== undefined && raw.actionUrl !== null && raw.actionUrl !== '') {
    if (typeof raw.actionUrl !== 'string' || !isAllowedActionUrl(raw.actionUrl.trim())) {
      return {
        ok: false,
        error:
          'actionUrl must be a Collabute app path such as /meetings/<id> or /chat/<id>, or collabute://open. Web links are not allowed. Leave it out if unsure.',
      };
    }
    actionUrl = raw.actionUrl.trim();
  }

  if (raw.priority !== undefined && raw.priority !== 'normal' && raw.priority !== 'high') {
    return { ok: false, error: 'priority must be normal or high.' };
  }
  const priority = raw.priority === 'high' ? 'high' : 'normal';

  return { ok: true, input: { title, description, actionUrl, priority } };
}

export type NotifyUserResult =
  | {
      success: true;
      status: 'sent' | 'queued';
      delivered: true;
      notificationId?: string;
      message: string;
    }
  | { success: false; status: 'skipped'; delivered: false; reason: string; message: string }
  | { success: false; status: 'duplicate'; delivered: false; message: string }
  | { success: false; status: 'limited'; delivered: false; error: string }
  | {
      success: false;
      status: 'rate_limited';
      delivered: false;
      rateLimited: true;
      retryAfterMs?: number;
      error: string;
    }
  | { success: false; status: 'invalid' | 'failed'; delivered: false; error: string };

export interface NotifyUserDeps {
  inboxClient: Pick<InboxClient, 'isAvailable' | 'notifyUserAsFlow'>;
  websocket?: Pick<WebSocketService, 'emitInboxNotification'>;
  /** Per-run cap, duplicates and rate limit; checked once the input is valid. */
  guard?: NotifyUserGuard;
}

const SKIPPED_MESSAGES: Record<string, string> = {
  delivery_mode_off: 'Not sent: the user turned off messages from agents.',
  referenced_user_or_org_not_found: "Not sent: the inbox couldn't find this user or organization.",
};

/**
 * Create the inbox item for the user the run belongs to. The recipient comes
 * from `owner` (the chat or job's user context), never from tool input.
 */
export async function executeNotifyUser(
  args: unknown,
  owner: { userId: string; organizationId: string },
  deps: NotifyUserDeps,
): Promise<NotifyUserResult> {
  const validated = validateNotifyUserArgs(args);
  if (!validated.ok) {
    return { success: false, status: 'invalid', delivered: false, error: validated.error };
  }
  if (!deps.inboxClient.isAvailable()) {
    return {
      success: false,
      status: 'failed',
      delivered: false,
      error: 'The inbox is not available right now. Nothing was sent.',
    };
  }

  const refusal = await deps.guard?.admit(validated.input);
  if (refusal) return refusal;

  let result: NotifyUserResult | undefined;
  try {
    result = toNotifyUserResult(
      await deps.inboxClient.notifyUserAsFlow({
        userId: owner.userId,
        organizationId: owner.organizationId,
        ...validated.input,
      }),
      owner.userId,
      deps,
    );
    return result;
  } finally {
    await deps.guard?.settle(validated.input, result?.delivered === true);
  }
}

function toNotifyUserResult(
  outcome: FlowMessageOutcome,
  userId: string,
  deps: NotifyUserDeps,
): NotifyUserResult {
  switch (outcome.status) {
    case 'created': {
      const { notification } = outcome;
      deps.websocket?.emitInboxNotification(userId, {
        id: notification.id,
        title: notification.title,
        description: notification.description,
        type: notification.type,
        sourceType: notification.sourceType,
        sourceId: notification.sourceId,
        actionUrl: notification.actionUrl,
        read: notification.read,
        createdAt: notification.createdAt,
        metadata: notification.metadata,
      });
      return {
        success: true,
        status: 'sent',
        delivered: true,
        notificationId: notification.id,
        message: 'Sent to their inbox.',
      };
    }
    case 'queued':
      return {
        success: true,
        status: 'queued',
        delivered: true,
        message: 'Accepted. Their inbox batches notifications, so it shows up with the next batch.',
      };
    case 'skipped':
      return {
        success: false,
        status: 'skipped',
        delivered: false,
        reason: outcome.reason,
        message: `${
          SKIPPED_MESSAGES[outcome.reason] ?? `Not sent: the inbox skipped it (${outcome.reason}).`
        } Do not retry; put what you wanted to tell them in your answer.`,
      };
    default:
      return {
        success: false,
        status: 'failed',
        delivered: false,
        error: "Couldn't reach the inbox. Nothing was sent.",
      };
  }
}

/** Inbox messages one run (a chat turn, a job, a scheduled run) may send. */
export const NOTIFY_USER_MAX_PER_RUN = 2;
/** How long a sent title counts as a repeat for the same run, e.g. on an Inngest retry. */
export const NOTIFY_USER_REPEAT_TTL_SECONDS = 24 * 60 * 60;
const LOCAL_SENT_MAX = 5_000;

export interface NotifyUserGuard {
  /** null to send, or the result that stops it. Reserves a slot under the cap. */
  admit(input: NotifyUserInput): Promise<NotifyUserResult | null>;
  /** After an admitted send: frees the slot unless it was delivered, and records it. */
  settle(input: NotifyUserInput, delivered: boolean): Promise<void>;
}

export interface NotifyUserRepeatStore {
  isAvailable(): boolean;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttl?: number): Promise<void>;
}

/** Sent titles when Redis is down: expiry time in ms by key, for this process only. */
const localSent = new Map<string, number>();

function rememberLocally(key: string, now: number): void {
  localSent.delete(key);
  localSent.set(key, now + NOTIFY_USER_REPEAT_TTL_SECONDS * 1000);
  while (localSent.size > LOCAL_SENT_MAX) {
    const oldest = localSent.keys().next().value;
    if (oldest === undefined) break;
    localSent.delete(oldest);
  }
}

function sentLocally(key: string, now: number): boolean {
  const expiresAt = localSent.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  localSent.delete(key);
  return false;
}

/** Test hook: forget what this process sent. */
export function resetNotifyUserRepeatsForTest(): void {
  localSent.clear();
}

/**
 * The cap, repeat check and rate limit for one run's notifyUser. `runKey`
 * names the run (job or conversation id), so a retried run sees what it
 * already sent; without one, only the cap applies.
 */
export function createNotifyUserGuard(options: {
  userId: string;
  runKey?: string;
  store?: NotifyUserRepeatStore;
  rateLimit?: () => Promise<{ allowed: boolean; retryAfterMs?: number }>;
  now?: () => number;
}): NotifyUserGuard {
  const now = options.now ?? Date.now;
  let reserved = 0;
  // Titles admitted and still sending: parallel calls in one step.
  const sending = new Set<string>();
  const keyFor = (input: NotifyUserInput) =>
    options.runKey
      ? `notify_user:sent:${options.userId}:${options.runKey}:${createHash('sha256')
          .update(input.title.toLowerCase())
          .digest('hex')
          .slice(0, 32)}`
      : null;
  const redis = () => (options.store?.isAvailable() ? options.store : null);

  const alreadySent = async (key: string): Promise<boolean> => {
    if (sentLocally(key, now())) return true;
    const store = redis();
    if (!store) return false;
    try {
      return Boolean(await store.get(key));
    } catch {
      return false;
    }
  };

  return {
    async admit(input) {
      if (reserved >= NOTIFY_USER_MAX_PER_RUN) {
        return {
          success: false,
          status: 'limited',
          delivered: false,
          error: `Not sent: a run can send at most ${NOTIFY_USER_MAX_PER_RUN} inbox messages and this one already has. Do not retry; put the rest in your answer.`,
        };
      }
      const key = keyFor(input);
      const duplicate: NotifyUserResult = {
        success: false,
        status: 'duplicate',
        delivered: false,
        message:
          'Already sent: this run left them a message with this title. Not sent again; do not retry.',
      };
      if (key && sending.has(key)) return duplicate;
      // Reserve before any await, so parallel calls in one step see it.
      reserved += 1;
      if (key) sending.add(key);
      const release = () => {
        reserved -= 1;
        if (key) sending.delete(key);
      };
      if (key && (await alreadySent(key))) {
        release();
        return duplicate;
      }
      const rateLimit = await options.rateLimit?.();
      if (rateLimit && !rateLimit.allowed) {
        release();
        return {
          success: false,
          status: 'rate_limited',
          delivered: false,
          rateLimited: true,
          retryAfterMs: rateLimit.retryAfterMs,
          error:
            'Not sent: too many inbox messages lately. Do not retry; put what you wanted to tell them in your answer.',
        };
      }
      return null;
    },
    async settle(input, delivered) {
      const key = keyFor(input);
      if (key) sending.delete(key);
      if (!delivered) {
        reserved -= 1;
        return;
      }
      if (!key) return;
      rememberLocally(key, now());
      const store = redis();
      if (!store) return;
      try {
        await store.set(key, '1', NOTIFY_USER_REPEAT_TTL_SECONDS);
      } catch {
        // The in-process copy still catches a retry on this instance.
      }
    },
  };
}

/** Text in quotes, code or a quoted reply: words the user is citing, not saying. */
const QUOTED_TEXT: RegExp[] = [
  /```[\s\S]*?```/g,
  /`[^`\n]*`/g,
  /^[ \t]*>.*$/gm,
  /"[^"\n]*"/g,
  /“[^”\n]*”/g,
  /„[^“”\n]*[“”]/g,
  /«[^»\n]*»/g,
  /‘[^’\n]*’/g,
  // 'like this', but not the apostrophe in "you're"
  /(^|[\s([{])'[^'\n]*'(?=$|[\s.,;:!?)\]}])/gm,
];

function withoutQuotedText(message: string): string {
  return QUOTED_TEXT.reduce(
    // Keep the space or bracket in front of a 'single-quoted' run.
    (text, pattern) =>
      text.replace(pattern, (_match, lead?: unknown) => (typeof lead === 'string' ? `${lead} ` : ' ')),
    message,
  );
}

// "ping me", "let me know", "tell me", "message me"
const PING_ME =
  /\b(?:(?:ping|notify|nudge|alert|buzz|message|text)\s+me|let\s+me\s+know|tell\s+me|get\s+back\s+to\s+me)\b/i;
// Flow finishing this turn's work: "when you're done", "once you finish", "when it's ready"
const WHEN_DONE =
  /\b(?:when|once|after|as\s+soon\s+as)\s+(?:you(?:['’]re|\s+are)\s+(?:done|finished|through)|you(?:['’]ve|\s+have)\s+(?:finished|completed)|you\s+(?:finish|complete|wrap\s+up)|(?:it|that|this)(?:['’]s|\s+is)\s+(?:done|finished|ready|complete|completed)(?!\s+\w+ing\b))/i;
// "in my inbox", "to the inbox", with a verb that leaves something there
const INBOX = /\b(?:in|to|into|via|through)\s+(?:my|the)\s+(?:collabute\s+)?inbox\b/i;
const INBOX_VERB = /\b(?:remind|send|leave|drop|put|add|post)\b/i;
// A time to wait for: notifyUser sends now, so these belong to the schedule tool.
const TIMED =
  /\b(?:later|tomorrow(?!['’]s)|tonight(?!['’]s)|this\s+(?:morning|afternoon|evening|weekend)|in\s+the\s+(?:morning|afternoon|evening)|next\s+(?:week|month|year|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|in\s+(?:an?|a\s+few|a\s+couple(?:\s+of)?|\d+|one|two|three|five|ten|fifteen|thirty)\s+(?:sec(?:ond)?|min(?:ute)?|hour|hr|day|week|month)s?|at\s+(?:\d{1,2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?|noon|midnight)|(?:on|by|until|till|next|this)\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:mon|tues|wednes|thurs|fri|satur|sun)day\s+(?:morning|afternoon|evening)|every\s+(?:\d+\s+\w+|other\s+\w+|day|morning|afternoon|evening|night|week|weekday|month|hour|year|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|end\s+of\s+(?:the\s+)?(?:day|week|month))\b/i;
// Something else happening: "when the deploy finishes", "once John replies"
const OTHER_EVENT =
  /\b(?:when|once|after|as\s+soon\s+as|if|whenever)\s+(?!you\b)(?:[\w'’-]+\s+){0,4}?(?:replies|responds|answers|writes\s+back|emails|calls|texts|arrives?|lands|deploys?|deployed|ships|shipped|merges|merged|goes\s+(?:live|out|down)|is\s+(?:live|deployed|merged|out|down)|starts|begins|ends|finishes|completes|passes|fails|breaks|changes|happens|comes\s+(?:in|back)|gets\s+back|signs|joins|books|cancels|updates)\b/i;

/**
 * Does a chat message ask Flow to ping the user once it finishes this turn's
 * work, or to leave something in their inbox now? Only then does a live chat
 * get notifyUser; on ordinary turns Flow just answers. notifyUser sends right
 * away, so requests that wait for a time or for something else to happen
 * ("remind me tomorrow", "notify me when John replies") don't count; quoted
 * text is ignored.
 */
export function isNotifyMeRequest(message: string): boolean {
  const text = withoutQuotedText(message);
  if (TIMED.test(text) || OTHER_EVENT.test(text)) return false;
  return (PING_ME.test(text) && WHEN_DONE.test(text)) || (INBOX.test(text) && INBOX_VERB.test(text));
}

/**
 * Runs that get notifyUser: background jobs and scheduled runs, so Flow can
 * report back, and chats where the user asked to be pinged. A scheduled run
 * whose inbox delivery is off doesn't get it.
 */
export function offersNotifyUser(input: {
  message: string;
  unattended: boolean;
  inboxDelivery?: boolean;
}): boolean {
  if (input.inboxDelivery === false) return false;
  return input.unattended || isNotifyMeRequest(input.message);
}

/** chat: a live chat; job: a background job; scheduled: a scheduled run. */
export type NotifyUserRunKind = 'chat' | 'job' | 'scheduled';

export function buildNotifyUserPromptSection(options: { run: NotifyUserRunKind }): string {
  const lines = [
    '## Messaging the user',
    '- notifyUser leaves the user a message in their Collabute inbox. It reaches only them, and it is sent immediately when you call it.',
    "- It can't wait for a time or an event. Never use it for a reminder at a later time (\"remind me tomorrow\", \"in 2 hours\", \"on Monday\") or for something that hasn't happened yet (\"when the deploy finishes\", \"when John replies\"): a timed reminder is a schedule, so use prepareCreateSchedule (load it with load_tools if needed). Don't say you will remind them later unless a schedule does it.",
    '- Use it when you finished something they asked to hear about, are blocked, need their input, or found something important.',
    `- Never use it for progress updates or to repeat what you already said in this chat. Send at most one per task; a run can send at most ${NOTIFY_USER_MAX_PER_RUN}.`,
    '- Keep the title short and specific ("Q3 churn report is ready", "Need your OK on the Acme invoice"). Put the detail in body.',
    '- Set actionUrl only to a Collabute page that helps, e.g. /chat/<id> or /meetings/<id>; web links are refused. Use priority high only when they must act soon.',
    '- If it says Not sent, do not retry; tell them in your answer instead.',
  ];
  if (options.run === 'scheduled') {
    lines.push(
      '- This is a scheduled run: your final answer is the reminder or report, and the schedule delivers it to their inbox. Do not call notifyUser for it. Use notifyUser only when you are blocked or need their input to go on.',
    );
  } else if (options.run === 'job') {
    lines.push(
      '- Your final answer here already reaches the user. Use notifyUser for a separate heads-up they should see now (you are blocked, need their input, or found something urgent), not to repeat the result.',
    );
  } else {
    lines.push(
      '- In this chat, use it only because the user asked to be pinged when you finish, or asked for a note in their inbox now.',
    );
  }
  return lines.join('\n');
}
