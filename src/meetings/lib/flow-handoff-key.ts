/**
 * Redis key of an action item a user handed to Flow. While it exists, Flow
 * may still mark that action item filed, so the row must not be deleted.
 */
export const FLOW_HANDOFF_KEY_PREFIX = 'flow:handoff:';

export function flowHandoffKey(userId: string, actionId: string): string {
  return `${FLOW_HANDOFF_KEY_PREFIX}${userId}:${actionId}`;
}

/** The action item id a handoff key names. */
export function actionIdFromFlowHandoffKey(key: string): string {
  return key.slice(key.lastIndexOf(':') + 1);
}
