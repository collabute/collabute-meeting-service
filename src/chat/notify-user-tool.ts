import { z } from 'zod';
import type { FlowMessageOutcome, InboxClient } from '../common/clients/inbox.client';
import type { WebSocketService } from '../websocket/websocket.service';

/**
 * notifyUser: Flow leaves the current user a message in Activity › Inbox.
 * It only writes to the user's own inbox, so it runs without prepare +
 * confirm, behind a per-user rate limit (tool-ratelimit.ts).
 */
export const NOTIFY_USER_TOOL_NAME = 'notifyUser';

export const NOTIFY_USER_TITLE_MAX = 120;
export const NOTIFY_USER_BODY_MAX = 2000;
const ACTION_URL_MAX = 2048;

export const NOTIFY_USER_DESCRIPTION =
  "Leave the user a message in their Collabute inbox (Activity › Inbox). It goes to this user only and arrives right away. " +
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
      'Optional link the item opens: an app path (/, /meetings, /meetings/<id>, /settings, /dictation, /inbox, ' +
        '/activity, /activity/jobs, /activity/inbox, /activity/scheduled, /chat/<id>, /schedules, /schedules/<id>), ' +
        'collabute://open, or an https:// URL.',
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

/** App paths the desktop can open, plus a few fixed targets. */
const APP_PATHS: RegExp[] = [
  /^\/$/,
  /^\/meetings(?:\/[A-Za-z0-9_-]+)?$/,
  /^\/settings$/,
  /^\/dictation$/,
  /^\/inbox$/,
  /^\/activity(?:\/(?:jobs|inbox|scheduled))?$/,
  /^\/chat\/[A-Za-z0-9_-]+$/,
  /^\/schedules(?:\/[A-Za-z0-9_-]+)?$/,
];

export function isAllowedActionUrl(value: string): boolean {
  if (value.length > ACTION_URL_MAX || /\s/.test(value)) return false;
  if (value.startsWith('/')) return APP_PATHS.some((pattern) => pattern.test(value));
  if (value === 'collabute://open') return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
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
          'actionUrl must be an app path such as /meetings/<id> or /chat/<id>, collabute://open, or an https:// URL without credentials. Leave it out if unsure.',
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
  | { success: false; status: 'invalid' | 'failed'; delivered: false; error: string };

export interface NotifyUserDeps {
  inboxClient: Pick<InboxClient, 'isAvailable' | 'notifyUserAsFlow'>;
  websocket?: Pick<WebSocketService, 'emitInboxNotification'>;
}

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

  const outcome: FlowMessageOutcome = await deps.inboxClient.notifyUserAsFlow({
    userId: owner.userId,
    organizationId: owner.organizationId,
    ...validated.input,
  });

  switch (outcome.status) {
    case 'created': {
      const { notification } = outcome;
      deps.websocket?.emitInboxNotification(owner.userId, {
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
        message:
          'Not sent: the user turned off messages from agents. Do not retry; put what you wanted to tell them in your answer.',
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

// "ping me", "notify me", "nudge me"
const PING_ME = /\b(?:ping|notify|nudge|alert|buzz)\s+me\b/i;
// "in my inbox", "to the inbox"
const INBOX = /\b(?:in|to|into|via|through)\s+(?:my|the)\s+(?:collabute\s+)?inbox\b/i;
const INBOX_VERB = /\b(?:remind|send|leave|drop|put|add|post)\b/i;
// "when you're done", "once it's finished", "when you finish"
const WHEN_DONE =
  /\b(?:when|once|after|as soon as)\s+(?:you|it|that|this)(?:'re|'s|\s+are|\s+is)?\s+(?:done|finished|ready|complete|completed|through)\b|\b(?:when|once)\s+you\s+finish\b/i;
const TELL_ME = /\b(?:let\s+me\s+know|tell\s+me|message\s+me|get\s+back\s+to\s+me|remind\s+me)\b/i;
// "remind me later", "remind me tomorrow", "remind me in 2 hours"
const REMIND_LATER =
  /\bremind\s+me\s+(?:later|tomorrow|tonight|next\s+week|this\s+(?:afternoon|evening)|in\s+(?:an?|\d+)\s+(?:min(?:ute)?|hour|day|week)s?|at\s+\d|on\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;

/**
 * Does a chat message explicitly ask Flow to ping the user or leave a
 * reminder in their inbox? Only then does a live chat get notifyUser; on
 * ordinary turns Flow just answers.
 */
export function isNotifyMeRequest(message: string): boolean {
  return (
    PING_ME.test(message) ||
    (INBOX.test(message) && INBOX_VERB.test(message)) ||
    (WHEN_DONE.test(message) && TELL_ME.test(message)) ||
    REMIND_LATER.test(message)
  );
}

/**
 * Runs that get notifyUser: background jobs and scheduled runs, so Flow can
 * report back, and chats where the user asked to be pinged.
 */
export function offersNotifyUser(input: { message: string; unattended: boolean }): boolean {
  return input.unattended || isNotifyMeRequest(input.message);
}

export function buildNotifyUserPromptSection(options: { unattended: boolean }): string {
  const lines = [
    '## Messaging the user',
    "- notifyUser leaves the user a message in their Collabute inbox. It reaches only them, and it arrives right away.",
    '- Use it when you finished something they asked to hear about, are blocked, need their input, or found something important.',
    '- Never use it for progress updates or to repeat what you already said in this chat. Send at most one per task.',
    '- Keep the title short and specific ("Q3 churn report is ready", "Need your OK on the Acme invoice"). Put the detail in body.',
    '- Set actionUrl only to a page that helps, e.g. /chat/<id> or /meetings/<id>. Use priority high only when they must act soon.',
    '- If it says the user turned off agent messages, do not retry; tell them in your answer instead.',
  ];
  if (options.unattended) {
    lines.push(
      '- Your final answer here already reaches the user. Use notifyUser for a separate heads-up they should see now (you are blocked, need their input, or found something urgent), not to repeat the result.',
    );
  } else {
    lines.push(
      '- In this chat, use it only because the user asked to be pinged or reminded. It cannot wait until later: for a reminder at a set time, create a schedule instead if you can.',
    );
  }
  return lines.join('\n');
}
