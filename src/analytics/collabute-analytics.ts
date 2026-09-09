import { PosthogAnalyticsService } from '../ai';

export const MEETING_ANALYTICS_EVENTS = {
  NOTIFICATION_MEETING_STARTING: 'Notification_Meeting_Starting',
  NOTIFICATION_PROCESSING_COMPLETE: 'Notification_Processing_Complete',
  WORKFLOW_STARTED: 'Workflow_Started',
  WORKFLOW_COMPLETED: 'Workflow_Completed',
  WORKFLOW_FAILED: 'Workflow_Failed',
  WORKFLOW_TIMING: 'Workflow_Timing',
  PATTERN_DETECTED_BLOCKER: 'Pattern_Detected_Blocker',
} as const;

export type MeetingAnalyticsEvent =
  (typeof MEETING_ANALYTICS_EVENTS)[keyof typeof MEETING_ANALYTICS_EVENTS];

type TrackMeetingEventInput = {
  event: MeetingAnalyticsEvent;
  distinctId?: string;
  organizationId?: string | null;
  traceId?: string;
  properties?: Record<string, unknown>;
};

export function trackMeetingEvent(
  analytics: PosthogAnalyticsService | undefined,
  input: TrackMeetingEventInput,
): void {
  if (!analytics?.isEnabled()) {
    return;
  }

  analytics.captureEvent(
    input.event,
    {
      distinctId: input.distinctId ?? 'system',
      traceId: input.traceId ?? `${input.event.toLowerCase()}_${Date.now()}`,
      groups: input.organizationId ? { organization: input.organizationId } : undefined,
    },
    {
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...input.properties,
    },
  );
}
