import { createId } from '@paralleldrive/cuid2';
import type { UserContext } from './chat.types';
import type { ChatService } from './chat.service';
import { callMacTool, type MacToolName } from './client-tools/mac-control';
import {
  PENDING_ACTION_KEY_PREFIX,
  PENDING_ACTION_TTL_SECONDS,
  type PendingMacAction,
} from './pending-action.types';

/**
 * Mac actions the desktop held for the user's OK: stored as a pending action
 * (the same confirm flow as every prepared action, so voice asks "Send it?"),
 * and re-sent approved once the user says yes. Split out of ChatService.
 */

export interface HeldMacCall {
  callId: string;
  tool: MacToolName;
  args: Record<string, unknown>;
  title: string;
}

/** Stores a held Mac call; the result tells the model it has NOT happened. */
export async function prepareMacAction(
  svc: Pick<ChatService, 'redis'>,
  userContext: UserContext,
  held: HeldMacCall,
): Promise<Record<string, unknown>> {
  const title = held.title.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Do this on the Mac';
  if (!svc.redis.isAvailable()) {
    return {
      type: 'mac_action',
      ok: false,
      requiresConfirmation: false,
      error: `"${title}" needs the user's OK, and approvals are unavailable right now. Nothing was done; tell the user.`,
    };
  }
  const pendingId = createId();
  const pending: PendingMacAction = {
    action: 'mac_action',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: { callId: held.callId, tool: held.tool, args: held.args, title },
  };
  await svc.redis.setJSON(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
    pending,
    PENDING_ACTION_TTL_SECONDS,
  );
  return {
    type: 'mac_action',
    ok: false,
    pendingId,
    requiresConfirmation: true,
    tool: held.tool,
    title,
    message: `"${title}" needs the user's OK. It has NOT happened. Stop here and ask in one short yes/no question what it will do (e.g. "Send it to Ana?"). Don't call confirmAction yourself; the user answers by voice, in the notch or in chat. Never say it's done, sent or pasted.`,
  };
}

/**
 * The user said yes: the desktop gets the same call again, approved. Only
 * an ok ack counts as done.
 */
export async function executeMacAction(
  svc: Pick<ChatService, 'macAgents'>,
  userContext: UserContext,
  payload: PendingMacAction['payload'],
): Promise<Record<string, unknown>> {
  if (!svc.macAgents) {
    return {
      type: 'mac_action_executed',
      success: false,
      error: "The Collabute app on your Mac isn't connected right now.",
    };
  }
  const outcome = await callMacTool(svc.macAgents, {
    userId: userContext.userId,
    tool: payload.tool,
    args: payload.args,
    callId: payload.callId,
    approved: true,
  });
  if (outcome.ok) {
    return {
      type: 'mac_action_executed',
      success: true,
      tool: payload.tool,
      title: payload.title,
      message: `Done: ${payload.title}.`,
    };
  }
  if (outcome.code === 'OFFLINE') {
    // Nothing reached the Mac, so nothing happened.
    return {
      type: 'mac_action_executed',
      success: false,
      notDone: true,
      error: "The Collabute app on your Mac isn't connected, so nothing was done.",
    };
  }
  return {
    type: 'mac_action_executed',
    success: false,
    code: outcome.code,
    // The desktop said it failed: that's known. Only a timeout leaves it open.
    ...(outcome.code === 'TIMEOUT' ? {} : { notDone: true }),
    error:
      outcome.code === 'NEEDS_APPROVAL'
        ? `The Mac still held "${payload.title}", so it wasn't done.`
        : `"${payload.title}" didn't go through: ${outcome.message}`,
  };
}
