import type { DetectedAction } from '../../meetings/lib/detected-action.types';

export interface ActionItemNotificationPayload {
  title: string;
  metadata: { actions: Array<{ title: string; quote: string }> };
}

/**
 * Builds the batched ACTION_ITEM_DETECTED notification payload (title text +
 * metadata.actions) from a `detectActions()` result, or `null` when there is
 * nothing to notify about.
 *
 * Pulled out of meeting-processor.workflow.ts's `detect-smart-actions` step
 * so the pluralization/mapping logic has a small, synchronous, unit-testable
 * surface independent of the surrounding 900+ line Inngest workflow — same
 * rationale as `resolveShareActionUrl` (share-action-url.ts) and the
 * meeting-signal-detection.ts helpers.
 */
export function buildActionItemNotification(
  actions: DetectedAction[],
  meetingTitle?: string | null,
): ActionItemNotificationPayload | null {
  if (actions.length === 0) return null;

  const count = actions.length;
  return {
    title: `${count} action item${count === 1 ? '' : 's'} detected in ${meetingTitle ?? 'your meeting'}`,
    metadata: {
      actions: actions.map((action) => ({
        title: action.proposal.title,
        quote: action.span.quote,
      })),
    },
  };
}
