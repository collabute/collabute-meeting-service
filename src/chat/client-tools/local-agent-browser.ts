import { createId } from '@paralleldrive/cuid2';
import { z } from 'zod';
import type { RedisService } from '../../redis';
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
 * A held Gmail Send also carries the hash of the draft read at that pause.
 * It is kept here, in Redis under the user, run, tab, ref and a fresh pauseId
 * that the paused result returns. The confirm must echo that pauseId; only
 * then is the hash added as approvedDraftHash, so the extension presses only
 * if the draft is still the one read when that pause was made (it refuses a
 * readable draft with no hash or a different one). A later pause on the same
 * ref gets its own pauseId, so approving an older prompt can't release a draft
 * that changed since. Neither the agent's arguments nor the desktop's
 * `confirm` can set the hash.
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
      /** From the paused result; required to release a held draft's hash. */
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
  /** Holds a paused click's draft hash until the user confirms it. */
  redis: Pick<RedisService, 'isAvailable' | 'getJSON' | 'setJSON' | 'del'>;
}

/** What a held click keeps for its confirm. */
interface HeldLocalAgentClick {
  label: string;
  draftHash: string;
}

/** Long enough for the user to answer in the notch; expiry fails closed. */
const HELD_CLICK_TTL_SECONDS = 15 * 60;

const heldClickKey = (userId: string, runId: string, tabId: string, ref: string, pauseId: string) =>
  `local-agent-click:${userId}:${runId}:${tabId}:${ref}:${pauseId}`;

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
    const { pauseId } = call.confirm;
    const key = pauseId
      ? heldClickKey(user.id, call.runId, call.confirm.tabId, call.confirm.ref, pauseId)
      : null;
    // No pauseId, an unknown one, or expired: no hash, and the extension
    // refuses a readable draft. Another pause's hash never applies here.
    const held =
      key && deps.redis.isAvailable()
        ? await deps.redis.getJSON<HeldLocalAgentClick>(key).catch(() => null)
        : null;
    const approvedDraftHash =
      held && held.label === call.confirm.label && typeof held.draftHash === 'string'
        ? held.draftHash
        : undefined;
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
        ...(approvedDraftHash ? { approvedDraftHash } : {}),
      },
      timeoutMs: BROWSER_TOOL_TIMEOUTS_MS.browserClick,
      emit,
      abortSignal,
    });
    if (!outcome.ok) return { ok: false, error: outcome.error };
    const result = (outcome.result ?? {}) as Record<string, unknown>;
    if (result.needsApproval === true) {
      return fail(
        'PAGE_CHANGED',
        'The page changed before it could be pressed. Take a new snapshot.',
      );
    }
    if (held && key) await deps.redis.del(key).catch(() => undefined);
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
      // Each pause holds its own hash, so an OK given for one pause can't
      // release the draft read at a later one. Only a kept draft's hash is
      // held: one whose text was dropped was never the user's to approve.
      const draftHash = click.draft ? click.draftHash : undefined;
      const pauseId = draftHash ? createId() : undefined;
      if (draftHash && pauseId) {
        const stored = deps.redis.isAvailable()
          ? await deps.redis
              .setJSON(
                heldClickKey(user.id, call.runId, click.tabId, click.ref, pauseId),
                { label: click.label, draftHash } satisfies HeldLocalAgentClick,
                HELD_CLICK_TTL_SECONDS,
              )
              .then(() => true)
              .catch(() => false)
          : false;
        // Without the hash the confirmed press would only be refused again.
        if (!stored) {
          return {
            type: 'browser_click',
            ok: false,
            error: "This click can't be held for the user's OK right now. Try again shortly.",
          };
        }
      }
      return {
        type: 'browser_click',
        ok: false,
        requiresConfirmation: true,
        tabId: click.tabId,
        ref: click.ref,
        ...(pauseId ? { pauseId } : {}),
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
