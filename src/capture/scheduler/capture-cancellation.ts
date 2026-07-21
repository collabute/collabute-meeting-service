import type { CaptureAttemptStatus } from '../contracts/capture.types';

export function requiresProviderCancellation(
  providerAttemptId: string | null | undefined,
  status: CaptureAttemptStatus | null | undefined,
): boolean {
  return Boolean(providerAttemptId) && status !== 'DONE';
}
