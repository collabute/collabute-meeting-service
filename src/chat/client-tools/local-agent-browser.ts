import { createId } from '@paralleldrive/cuid2';
import { z } from 'zod';
import type { BrowserExtensionService } from './browser-extension.service';
import { screenshotFor } from './browser-screenshots';
import { buildBrowserTools, frameBrowserResult } from './browser-tools';
import type { ClientToolBridge } from './client-tool-bridge.service';
import { BROWSER_TOOL_NAMES, BROWSER_TOOL_TIMEOUTS_MS } from './client-tool.types';

/**
 * Browser calls for agents running on the user's Mac (Codex, Claude, Grok,
 * driven by the desktop app). They go to Flow in Chrome exactly like Flow's
 * own chat calls: same tools, same framing, same extension-side policy (Flow
 * tabs only, no password/payment fields, sends need the user's OK).
 *
 * A Send/Submit click comes back as requiresConfirmation. The desktop asks the
 * user in the notch and, on their OK, calls again with `confirm`. That is the
 * only way approvedLabel reaches the extension from here; the agent's own
 * arguments can't carry it.
 *
 * A Gmail Send the extension paused on its draft is the exception: the notch
 * shows only the label and URL, never the email, so the user can't approve
 * what it says. No draft hash is held or forwarded from here, and without
 * approvedDraftHash the extension won't press a Send whose draft it can read.
 * So that click isn't offered for an OK at all: the result tells the agent
 * the email is ready and the user presses Send in Gmail themselves. A confirm
 * the extension still refuses for its draft says the same.
 */

export const LocalAgentBrowserCallSchema = z.object({
  /** The desktop's run id, used as the bridge conversation id. */
  runId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9_-]+$/),
  name: z.enum(BROWSER_TOOL_NAMES),
  arguments: z.record(z.string(), z.unknown()).default({}),
  confirm: z
    .object({
      tabId: z.string().trim().min(1).max(64),
      ref: z.string().trim().min(1).max(32),
      label: z.string().min(1).max(200),
      /**
       * From an older paused result, which held a draft's hash under it.
       * Still accepted, and ignored: no hash is held or forwarded now.
       */
      pauseId: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
    })
    .optional(),
});

export type LocalAgentBrowserCall = z.infer<typeof LocalAgentBrowserCallSchema>;

export type LocalAgentBrowserResponse =
  | { ok: true; result: Record<string, unknown>; image?: { data: string; mediaType: string } }
  | { ok: false; error: { code: string; message: string } };

export interface LocalAgentBrowserDeps {
  bridge: Pick<ClientToolBridge, 'call'>;
  extension: Pick<BrowserExtensionService, 'isOnline' | 'emitter'>;
}

/** Why a local agent's Gmail Send is the user's to press, for the agent. */
export const LOCAL_AGENT_SEND_LEFT_TO_USER =
  "This Send is for an email in Gmail, and the user can't be shown that email here, so Flow in Chrome won't press it. Do not retry. Tell the user the email is ready in Gmail and they need to press Send themselves.";

/**
 * A refused confirm that carries a draft: a Gmail Send. A `draftSkipped`
 * code alone isn't one; the extension skips the draft on its own only for
 * clicks that aren't a Gmail Send (e.g. "not-send" for a Settings save).
 */
const hasDraft = (result: Record<string, unknown>): boolean =>
  result.draft !== undefined && result.draft !== null;

const fail = (code: string, message: string): LocalAgentBrowserResponse => ({
  ok: false,
  error: { code, message },
});

export async function runLocalAgentBrowserCall(
  deps: LocalAgentBrowserDeps,
  user: { id: string; organizationId: string },
  call: LocalAgentBrowserCall,
  abortSignal?: AbortSignal,
): Promise<LocalAgentBrowserResponse> {
  if (!(await deps.extension.isOnline(user.id).catch(() => false))) {
    return fail(
      'CHROME_OFFLINE',
      "Flow in Chrome isn't connected. Ask the user to open Chrome, or to connect it in Collabute Settings.",
    );
  }
  const conversationId = `local-agent:${call.runId}`;
  const emit = deps.extension.emitter(user.id);

  if (call.confirm) {
    if (call.name !== 'browserClick') {
      return fail('INVALID_ARGUMENTS', 'Only browserClick can be confirmed.');
    }
    // Never an approvedDraftHash: the extension refuses a Send whose draft
    // it can read, which leaves it to the user.
    const outcome = await deps.bridge.call({
      userId: user.id,
      organizationId: user.organizationId,
      conversationId,
      toolCallId: createId(),
      name: 'browserClick',
      arguments: {
        tabId: call.confirm.tabId,
        ref: call.confirm.ref,
        approvedLabel: call.confirm.label,
      },
      timeoutMs: BROWSER_TOOL_TIMEOUTS_MS.browserClick,
      emit,
      abortSignal,
    });
    if (!outcome.ok) return { ok: false, error: outcome.error };
    const result = (outcome.result ?? {}) as Record<string, unknown>;
    if (result.needsApproval === true) {
      if (hasDraft(result)) return fail('SEND_LEFT_TO_USER', LOCAL_AGENT_SEND_LEFT_TO_USER);
      return fail(
        'PAGE_CHANGED',
        'The page changed before it could be pressed. Take a new snapshot.',
      );
    }
    return { ok: true, result: frameBrowserResult('browserClick', result) };
  }

  const tools = buildBrowserTools({
    bridge: deps.bridge,
    userId: user.id,
    organizationId: user.organizationId,
    conversationId,
    emit,
    abortSignal,
    prepareCommitClick: async (click) => {
      // A Gmail Send paused on its draft (kept, or sent and dropped by the
      // server): the OK in the notch couldn't press it, so it isn't asked
      // for. A draftSkipped code from the extension alone ("not-send") is a
      // click that isn't a Gmail Send, and is asked for as before.
      if (click.draft || click.draftDropped === true) {
        return {
          type: 'browser_click',
          ok: false,
          sendLeftToUser: true,
          tabId: click.tabId,
          ref: click.ref,
          error: LOCAL_AGENT_SEND_LEFT_TO_USER,
          untrustedPageContent: { label: click.label, url: click.url },
        };
      }
      return {
        type: 'browser_click',
        ok: false,
        requiresConfirmation: true,
        tabId: click.tabId,
        ref: click.ref,
        untrustedPageContent: { label: click.label, url: click.url },
      };
    },
  });
  const tool = tools[call.name];
  // browserClick strips the approval fields itself; drop them everywhere to be sure.
  const { approvedLabel: _never, approvedDraftHash: _neverHash, ...args } = call.arguments;
  const parsed = tool.inputSchema.safeParse(args);
  if (!parsed.success) {
    return fail(
      'INVALID_ARGUMENTS',
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
        .join('; '),
    );
  }
  const result = (await tool.execute(parsed.data, {
    toolCallId: createId(),
    abortSignal,
  })) as Record<string, unknown>;
  const screenshotId = typeof result.screenshotId === 'string' ? result.screenshotId : null;
  const shot = screenshotId ? screenshotFor(screenshotId) : null;
  if (shot) {
    const { screenshotId: _id, ...rest } = result;
    return { ok: true, result: rest, image: { data: shot.data, mediaType: shot.mediaType } };
  }
  return { ok: true, result };
}
