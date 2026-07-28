import type { CaptureSessionStatus } from '../contracts/capture.types';

export const RECONCILABLE_CAPTURE_SESSION_STATUSES = [
  'REQUESTED',
  'SCHEDULED',
  'DISPATCHING',
  'ACTIVE',
  'PROCESSING',
  'CANCEL_REQUESTED',
] as const satisfies readonly CaptureSessionStatus[];

export function isReconcilableCaptureSessionStatus(status: CaptureSessionStatus): boolean {
  return RECONCILABLE_CAPTURE_SESSION_STATUSES.includes(
    status as (typeof RECONCILABLE_CAPTURE_SESSION_STATUSES)[number],
  );
}
