import { createId } from '@paralleldrive/cuid2';
import { z } from 'zod';
import type { MacAgentsService, MacControlTarget } from './mac-agents.service';

/**
 * Flow using the user's Mac itself: the server sends one `mac-control:call`
 * to the desktop socket and the desktop answers in the socket.io ack. The
 * desktop holds risky actions (sending to people, paying, deleting) and
 * answers NEEDS_APPROVAL; the same call is sent again with `approved: true`
 * once the user says yes.
 */

/** Server → desktop: run one Mac tool; the result comes back in the ack. */
export const MAC_CONTROL_CALL_EVENT = 'mac-control:call';

export const MAC_TOOL_NAMES = [
  'mac_apps',
  'mac_read',
  'mac_screenshot',
  'mac_open',
  'mac_focus',
  'mac_click',
  'mac_fill',
  'mac_type',
  'mac_paste',
  'mac_key',
  'mac_scroll',
  'mac_drag',
  'mac_menu',
  'mac_clipboard',
  'mac_applescript',
  'mac_shortcut',
] as const;

export type MacToolName = (typeof MAC_TOOL_NAMES)[number];
export const MAC_TOOL_NAME_SET: ReadonlySet<string> = new Set(MAC_TOOL_NAMES);

/** How long the desktop gets to answer; scripts and Shortcuts can take a while. */
export const MAC_TOOL_TIMEOUT_MS = 25_000;
export const MAC_SLOW_TOOL_TIMEOUT_MS = 60_000;
const SLOW_TOOLS: ReadonlySet<MacToolName> = new Set(['mac_applescript', 'mac_shortcut']);

export function macToolTimeoutMs(tool: MacToolName): number {
  return SLOW_TOOLS.has(tool) ? MAC_SLOW_TOOL_TIMEOUT_MS : MAC_TOOL_TIMEOUT_MS;
}

export const MAC_ERROR_CODES = [
  'NO_PERMISSION',
  'APP_NOT_FOUND',
  'ELEMENT_NOT_FOUND',
  'SECURE_FIELD',
  'SECURE_INPUT',
  'SCREEN_LOCKED',
  'INVALID_ARGS',
  'TIMEOUT',
  'FAILED',
  // Answers to an approved re-send: nothing was done either way.
  'TARGET_CHANGED',
  'NOT_HELD',
] as const;

/**
 * Errors the desktop reports, plus OFFLINE when no desktop took the call and
 * ABORTED when the turn stopped waiting for it.
 */
export type MacErrorCode = (typeof MAC_ERROR_CODES)[number] | 'OFFLINE' | 'ABORTED';

/** How much of a held call's preview (the text or script) is kept. */
/**
 * Longest approval preview kept. The desktop sends the whole script or
 * Shortcut input (up to 4000 characters, up to 6000 once control characters are shown as escapes) so the user approves what they can
 * read in full; paste and type previews carry a "(+N more characters)" note.
 */
export const MAC_APPROVAL_PREVIEW_MAX_CHARS = 6_000;

export interface MacControlCallPayload {
  callId: string;
  tool: MacToolName;
  args: Record<string, unknown>;
  approved?: boolean;
}

/** One Mac tool call, as the tools see it. */
export type MacCallOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; code: MacErrorCode; message: string }
  | {
      ok: false;
      code: 'NEEDS_APPROVAL';
      message: string;
      approvalTitle: string;
      /** The text to be pasted or typed, or the script; untrusted. */
      approvalPreview?: string;
    };

const AckErrorSchema = z.object({
  code: z.string().max(40),
  message: z.string().max(2_000).default(''),
});

const AckSchema = z.union([
  z.object({ ok: z.literal(true), result: z.record(z.string(), z.unknown()).default({}) }),
  z.object({
    ok: z.literal(false),
    error: AckErrorSchema,
    approval: z
      .object({
        title: z.string().max(300),
        // Cut rather than refused: the desktop caps it, but a long one must not lose the hold.
        preview: z.string().optional().catch(undefined),
      })
      .optional(),
  }),
]);

const KNOWN_CODES: ReadonlySet<string> = new Set(MAC_ERROR_CODES);

/** The desktop's ack as an outcome; anything that isn't one of the three shapes is FAILED. */
export function parseMacAck(raw: unknown): MacCallOutcome {
  const parsed = AckSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'FAILED', message: 'The Mac app sent back an unreadable answer.' };
  }
  const ack = parsed.data;
  if (ack.ok) return { ok: true, result: ack.result };
  if (ack.error.code === 'NEEDS_APPROVAL') {
    const preview = ack.approval?.preview?.trim().slice(0, MAC_APPROVAL_PREVIEW_MAX_CHARS);
    return {
      ok: false,
      code: 'NEEDS_APPROVAL',
      message: ack.error.message || 'This needs the user’s OK.',
      approvalTitle:
        (ack.approval?.title ?? ack.error.message ?? '').trim() || 'Do this on the Mac',
      ...(preview ? { approvalPreview: preview } : {}),
    };
  }
  const code = KNOWN_CODES.has(ack.error.code) ? (ack.error.code as MacErrorCode) : 'FAILED';
  return { ok: false, code, message: ack.error.message || 'The Mac could not do that.' };
}

export interface MacCallInput {
  userId: string;
  tool: MacToolName;
  args: Record<string, unknown>;
  /** Re-sending a held call: the same callId, approved. */
  callId?: string;
  approved?: boolean;
  /** The socket from the turn; looked up again when missing. */
  target?: MacControlTarget | null;
  /**
   * An approved re-send goes to the socket that held the call and nowhere
   * else: if it's gone, nothing is sent.
   */
  socketId?: string;
  /** Stops waiting when the turn is stopped; the call may still finish on the Mac. */
  abortSignal?: AbortSignal;
}

/** The outcome of one call, with the call and the socket it went to. */
export type MacCallResult = MacCallOutcome & { callId: string; socketId?: string };

/**
 * Sends one Mac tool call to the user's live desktop and waits for its ack.
 * Never throws: no desktop, no answer in time and a bad answer each come back
 * as an error outcome the model can explain.
 */
export async function callMacTool(
  macAgents: Pick<MacAgentsService, 'macControl' | 'emitWithAck'>,
  input: MacCallInput,
): Promise<MacCallResult> {
  const callId = input.callId ?? createId();
  if (input.abortSignal?.aborted) {
    return {
      callId,
      ok: false,
      code: 'ABORTED',
      message: 'The turn was stopped; nothing was sent to the Mac.',
    };
  }
  const socketId =
    input.socketId ??
    (input.target ?? (await macAgents.macControl(input.userId).catch(() => null)))?.socketId;
  if (!socketId) {
    return {
      callId,
      ok: false,
      code: 'OFFLINE',
      message: "The Collabute app on the user's Mac isn't connected right now.",
    };
  }
  const timeoutMs = macToolTimeoutMs(input.tool);
  const payload: MacControlCallPayload = {
    callId,
    tool: input.tool,
    args: input.args,
    ...(input.approved ? { approved: true } : {}),
  };
  const sent = await macAgents.emitWithAck(
    socketId,
    MAC_CONTROL_CALL_EVENT,
    payload,
    timeoutMs,
    input.abortSignal,
  );
  if (sent.kind === 'offline') {
    return {
      callId,
      socketId,
      ok: false,
      code: 'OFFLINE',
      message: "The Collabute app on the user's Mac isn't connected right now.",
    };
  }
  if (sent.kind === 'aborted') {
    return {
      callId,
      socketId,
      ok: false,
      code: 'ABORTED',
      message: `The turn was stopped while the Mac was running ${input.tool}. It may or may not have happened.`,
    };
  }
  if (sent.kind === 'timeout') {
    return {
      callId,
      socketId,
      ok: false,
      code: 'TIMEOUT',
      message: `The Mac did not finish ${input.tool} within ${Math.round(timeoutMs / 1000)}s. It may or may not have happened; check before trying again.`,
    };
  }
  return { callId, socketId, ...parseMacAck(sent.response) };
}
