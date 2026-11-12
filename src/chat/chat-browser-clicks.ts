import type { UserContext } from './chat.types';
import {
  type ChromeClickDraft,
  type PendingAction,
  PENDING_ACTION_KEY_PREFIX,
  type PendingChromeClick,
  CHROME_SEND_LEFT_TO_USER_FOR_MODEL,
  PENDING_ACTION_TTL_SECONDS,
  CHROME_SEND_LEFT_TO_USER_MESSAGE,
  type PendingCloudBrowserClick,
} from './pending-action.types';
import { draftSkippedFrom } from './client-tools';
import { createId } from '@paralleldrive/cuid2';
import type { ChatService } from './chat.service';

/**
 * Send/Submit clicks in the user's Chrome and in a job's cloud browser: the
 * approval they wait for, the stored draft, and running the approved click.
 * Split out of ChatService.
 */

/** SET KEYS[1] to ARGV[2] only if it still holds ARGV[1], keeping its TTL. */
export const SET_IF_UNCHANGED_KEEP_TTL_SCRIPT = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
  local ttl = redis.call("PTTL", KEYS[1])
  if ttl <= 0 then return 0 end
  redis.call("SET", KEYS[1], ARGV[2], "PX", ttl)
  return 1
`;

/**
 * The draft a pending Flow in Chrome Send click will send, exactly as the
 * extension read it and stored for confirm. The tool_result a stream yields
 * never carries it (it's page content, kept from the model), so a surface
 * with a Send button is built from this. Null when it's missing, expired,
 * another user's or organization's, not a Chrome click, or has no draft.
 */
export async function storedChromeClickDraft(
  svc: ChatService,
  pendingId: string,
  userContext: UserContext,
): Promise<ChromeClickDraft | null> {
  if (!pendingId || !svc.redis.isAvailable()) return null;
  const pending = await svc.redis.getJSON<PendingAction>(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
  );
  if (
    !pending ||
    pending.action !== 'chrome_click' ||
    pending.userId !== userContext.userId ||
    pending.organizationId !== userContext.organizationId
  ) {
    return null;
  }
  return pending.payload.draft ?? null;
}

/**
 * The extension's reason for reading no draft on a paused Chrome click
 * ("too-large", …), for the voice turn's log. Re-checked against the
 * [a-z-]{1,40} code shape on the way out. Null when there is none, or the
 * action is missing, expired, another user's or not a Chrome click.
 */
export async function storedChromeClickDraftSkipped(
  svc: ChatService,
  pendingId: string,
  userContext: UserContext,
): Promise<string | null> {
  if (!pendingId || !svc.redis.isAvailable()) return null;
  const pending = await svc.redis.getJSON<PendingAction>(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
  );
  if (
    !pending ||
    pending.action !== 'chrome_click' ||
    pending.userId !== userContext.userId ||
    pending.organizationId !== userContext.organizationId
  ) {
    return null;
  }
  return draftSkippedFrom(pending.payload.draftSkipped) ?? null;
}

/**
 * Records on a paused Chrome click that the voice turn built a Letter from
 * its draft and is sending it to the desktop: half of what lets confirm
 * forward the draft's hash. Updated in place and only if unchanged, keeping
 * the action's TTL. False when it's missing, expired, another user's, not
 * a Chrome click, has no draft, holds a draft other than the one the Letter
 * was built from (`letterDraftHash`), or changed meanwhile: then no Letter.
 */
export async function markChromeClickLetterBuilt(
  svc: ChatService,
  pendingId: string,
  userContext: UserContext,
  letterDraftHash: string,
): Promise<boolean> {
  if (!letterDraftHash) return false;
  if (!pendingId || !svc.redis.isAvailable()) return false;
  const key = `${PENDING_ACTION_KEY_PREFIX}${pendingId}`;
  const raw = await svc.redis.get(key);
  if (!raw) return false;
  let pending: PendingAction;
  try {
    pending = JSON.parse(raw) as PendingAction;
  } catch {
    return false;
  }
  if (
    !pending ||
    pending.action !== 'chrome_click' ||
    pending.userId !== userContext.userId ||
    pending.organizationId !== userContext.organizationId ||
    !pending.payload.draft ||
    // The hash confirm would forward must be the Letter's draft's.
    (pending.payload.draftHash ?? pending.payload.draft.hash) !== letterDraftHash
  ) {
    return false;
  }
  if (pending.payload.letterBuilt === true) return true;
  const marked: PendingChromeClick = {
    ...pending,
    payload: { ...pending.payload, letterBuilt: true },
  };
  const updated = await svc.redis.evalScript(
    SET_IF_UNCHANGED_KEEP_TTL_SCRIPT,
    [key],
    [raw, JSON.stringify(marked)],
  );
  return updated === 1;
}

/** Holds a job's committing click in the cloud browser for the user's OK. */
/**
 * Flow in Chrome: a send/submit click waits for the user's OK. The notch,
 * voice and chat all show it as a confirmation.
 */
export async function prepareChromeClick(
  svc: ChatService,
  userContext: UserContext,
  click: PendingChromeClick['payload'],
  { letterSurfaces = false }: { letterSurfaces?: boolean } = {},
): Promise<Record<string, unknown>> {
  // A Gmail Send that can never be shown in a Letter here (text chat, a
  // background job, a draft the server dropped): an OK couldn't press it,
  // so none is asked for. A voice turn with surfaces may build a Letter.
  if (click.draftDropped === true || (click.draft && !letterSurfaces)) {
    return {
      type: 'chrome_click',
      requiresConfirmation: false,
      sendLeftToUser: true,
      untrustedPageContent: { label: click.label, url: click.url },
      error: CHROME_SEND_LEFT_TO_USER_FOR_MODEL,
      message: CHROME_SEND_LEFT_TO_USER_FOR_MODEL,
    };
  }
  const pendingId = createId();
  const pending: PendingChromeClick = {
    action: 'chrome_click',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: click,
  };
  await svc.redis.setJSON(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
    pending,
    PENDING_ACTION_TTL_SECONDS,
  );
  let site = click.url;
  try {
    site = new URL(click.url).hostname.replace(/^www\./, '');
  } catch {
    // Keep the URL.
  }
  return {
    type: 'chrome_click',
    pendingId,
    requiresConfirmation: true,
    site,
    // The label comes from the page.
    untrustedPageContent: { label: click.label, url: click.url },
    // The draft's text stays out: it's page content. The voice turn reads
    // it from the stored action to show it.
    hasDraft: click.draft !== undefined,
    message: `Pressing "${click.label.slice(0, 80)}" on ${site} needs the user's OK. It has NOT happened yet. Stop and ask in one short sentence what it will do (e.g. "Send it to Boardy?"). Never say it's sent, done or prepared elsewhere.`,
  };
}

/**
 * The user OK'd a Flow in Chrome click: the extension presses it now. A
 * Gmail Send the extension paused on its draft is pressed only with
 * `approvedDraftHash`, and that is sent only for a draft the user was
 * shown: a kept draft whose Letter the voice turn built (`letterBuilt`)
 * and the desktop says was on screen for the yes (`letterShown`). Any
 * other confirm of a click with draft info (text chat, the model's
 * confirmAction, a refused Letter, a plain card, an older desktop, a
 * dropped draft) leaves Send to the user without calling the extension.
 */
export async function executeChromeClick(
  svc: ChatService,
  userContext: UserContext,
  click: PendingChromeClick['payload'],
  letterShown = false,
): Promise<Record<string, unknown>> {
  const leftToUser = chromeClickSendLeftToUser(click, letterShown);
  if (leftToUser) return leftToUser;
  const approvedDraftHash = chromeClickApprovedDraftHash(click, letterShown);
  if (!svc.browserExtension || !(await svc.browserExtension.isOnline(userContext.userId))) {
    return {
      type: 'chrome_click_executed',
      success: false,
      error: "Your browser isn't connected to Flow right now. Open it and try again.",
    };
  }
  const outcome = await svc.clientToolBridge.call({
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    conversationId: `confirm:${click.tabId}`,
    toolCallId: createId(),
    name: 'browserClick',
    // Only this path sets approvedLabel and approvedDraftHash; the model's
    // browserClick can't. With the hash, the extension refuses the click if
    // the draft changed after the user saw it.
    arguments: {
      tabId: click.tabId,
      ref: click.ref,
      approvedLabel: click.label,
      ...(approvedDraftHash ? { approvedDraftHash } : {}),
    },
    timeoutMs: 30_000,
    emit: svc.browserExtension.emitter(userContext.userId),
  });
  if (!outcome.ok) {
    return { type: 'chrome_click_executed', success: false, error: outcome.error.message };
  }
  const result = (outcome.result ?? {}) as Record<string, unknown>;
  if (result.needsApproval === true) {
    return {
      type: 'chrome_click_executed',
      success: false,
      error: 'The page changed before it could be pressed. Ask again.',
    };
  }
  return { type: 'chrome_click_executed', success: true, label: click.label, url: result.url };
}

/**
 * The draft hash confirm forwards: only for a kept draft whose Letter was
 * built (`letterBuilt`) and on screen for the yes (`letterShown`).
 */
export function chromeClickApprovedDraftHash(
  click: PendingChromeClick['payload'],
  letterShown: boolean,
): string | undefined {
  // Actions stored before `draftHash` existed carry the hash in the draft.
  const draftHash = click.draft ? (click.draftHash ?? click.draft.hash) : undefined;
  return draftHash && click.letterBuilt === true && letterShown ? draftHash : undefined;
}

/**
 * The non-retryable "press Send yourself" result for a confirm of a Gmail
 * Send that wasn't shown (a kept draft without an approved hash, or a
 * draft the server dropped), or null. A `draftSkipped` code from the
 * extension alone ("not-send") is a click that isn't a Gmail Send, and is
 * pressed with approvedLabel as before.
 */
export function chromeClickSendLeftToUser(
  click: PendingChromeClick['payload'],
  letterShown: boolean,
): Record<string, unknown> | null {
  const gmailSend = click.draft !== undefined || click.draftDropped === true;
  if (!gmailSend || chromeClickApprovedDraftHash(click, letterShown)) return null;
  return {
    type: 'chrome_click_executed',
    success: false,
    sendLeftToUser: true,
    error: CHROME_SEND_LEFT_TO_USER_MESSAGE,
    message: CHROME_SEND_LEFT_TO_USER_MESSAGE,
  };
}

export async function prepareCloudBrowserClick(
  svc: ChatService,
  userContext: UserContext,
  jobId: string,
  click: { url: string; ref: number; label: string },
): Promise<Record<string, unknown>> {
  const pendingId = createId();
  const pending: PendingCloudBrowserClick = {
    action: 'cloud_browser_click',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: { jobId, ...click },
  };
  await svc.redis.setJSON(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
    pending,
    PENDING_ACTION_TTL_SECONDS,
  );
  let site = click.url;
  try {
    site = new URL(click.url).hostname.replace(/^www\./, '');
  } catch {
    // Keep the URL.
  }
  return {
    type: 'cloud_browser_click',
    pendingId,
    requiresConfirmation: true,
    site,
    // The label comes from the page.
    untrustedPageContent: { label: click.label, url: click.url },
    message: `Clicking "${click.label.slice(0, 80)}" on ${site} needs the user's OK. Stop here and say what it will do.`,
  };
}
