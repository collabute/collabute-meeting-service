import { PosthogAnalyticsService } from '../ai';

export const MEETING_ANALYTICS_EVENTS = {
  NOTIFICATION_MEETING_STARTING: 'Notification_Meeting_Starting',
  NOTIFICATION_PROCESSING_COMPLETE: 'Notification_Processing_Complete',
  WORKFLOW_STARTED: 'Workflow_Started',
  WORKFLOW_COMPLETED: 'Workflow_Completed',
  WORKFLOW_FAILED: 'Workflow_Failed',
  PATTERN_DETECTED_BLOCKER: 'Pattern_Detected_Blocker',
} as const;

export type MeetingAnalyticsEvent =
  (typeof MEETING_ANALYTICS_EVENTS)[keyof typeof MEETING_ANALYTICS_EVENTS];

const MAX_ANALYTICS_ERROR_LENGTH = 500;

/**
 * Walks an error's `cause` chain looking for a driver error code (e.g. a
 * Postgres SQLSTATE like `23505`). Mirrors the nested shape used by database
 * drivers wrapped by Drizzle.
 */
function extractErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && candidate.code.length > 0) {
      return candidate.code;
    }
    current = candidate.cause;
  }
  return undefined;
}

/**
 * Produces a privacy-safe representation of an error for analytics/telemetry.
 *
 * Database query errors — notably Drizzle's `DrizzleQueryError` — embed the full
 * SQL statement *and its bound parameters* in `error.message`
 * (`Failed query: <sql>\nparams: <values>`). For a transcript insert those bound
 * parameters contain the entire meeting transcript, so the raw message must
 * never be attached to a PostHog event. We keep the error name and a SQLSTATE
 * code, and strip any bound-parameter payload from the message.
 */
export function sanitizeAnalyticsError(error: unknown): {
  errorName: string;
  errorCode?: string;
  error: string;
} {
  if (!(error instanceof Error)) {
    return { errorName: 'UnknownError', error: 'Unknown error' };
  }

  const errorCode = extractErrorCode(error);

  // Drop everything from Drizzle's `params:` marker onward — that section holds
  // the bound values (potentially raw row data such as a full transcript). The
  // preceding `Failed query: <sql>` only contains column names and `$n`
  // placeholders, which are safe to keep for debugging.
  let message = error.message.split(/\n\s*params:/i)[0];

  // Backstop: never emit an unbounded message regardless of its shape.
  if (message.length > MAX_ANALYTICS_ERROR_LENGTH) {
    message = `${message.slice(0, MAX_ANALYTICS_ERROR_LENGTH)}…`;
  }

  return {
    errorName: error.name,
    ...(errorCode ? { errorCode } : {}),
    error: message,
  };
}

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
