/**
 * Calendar sessions retain their event-derived anchor across retries. Moving
 * that anchor to the request time makes the next calendar sync look like a
 * reschedule and can cancel a healthy provider attempt.
 */
export function resolveRetryScheduledJoinAt(
  calendarEventId: string | null,
  scheduledJoinAt: Date | null,
  requestedAt: Date,
): Date {
  return calendarEventId && scheduledJoinAt ? scheduledJoinAt : requestedAt;
}
