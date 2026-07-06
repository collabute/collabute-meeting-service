/**
 * Resolves the notification `actionUrl` from a (possibly absent) share token.
 *
 * Pulled out of meeting-processor.workflow.ts's `stream-overview` step so the
 * null-handling has a small, synchronous, unit-testable surface independent
 * of the surrounding 900+ line Inngest workflow.
 */
export function resolveShareActionUrl(
  shareToken: string | null,
  buildShareUrl: (token: string) => string,
): string | undefined {
  return shareToken ? buildShareUrl(shareToken) : undefined;
}
