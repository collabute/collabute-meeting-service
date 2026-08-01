import { setTimeout as sleep } from 'node:timers/promises';

const TRANSIENT_CONNECTION_CODES = new Set([
  'ETIMEDOUT',
  'ENETUNREACH',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
]);

type ErrorWithCause = {
  code?: unknown;
  cause?: unknown;
  errors?: unknown;
};

export function isTransientDatabaseConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const candidate = error as ErrorWithCause;
  if (typeof candidate.code === 'string' && TRANSIENT_CONNECTION_CODES.has(candidate.code)) {
    return true;
  }

  if (isTransientDatabaseConnectionError(candidate.cause)) return true;

  return (
    Array.isArray(candidate.errors) &&
    candidate.errors.some((nested) => isTransientDatabaseConnectionError(nested))
  );
}

interface TransientDatabaseRetryOptions {
  attempts?: number;
  delaysMs?: readonly number[];
  onRetry?: (error: unknown, nextAttempt: number, delayMs: number) => void;
  wait?: (delayMs: number) => Promise<void>;
}

/**
 * Retry a read-only database operation when the connection itself is transiently
 * unavailable. Callers must not wrap mutations or other non-idempotent work.
 */
export async function retryTransientDatabaseRead<T>(
  operation: () => Promise<T>,
  options: TransientDatabaseRetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 4;
  const delaysMs = options.delaysMs ?? [500, 1_500, 3_000];
  const wait = options.wait ?? ((delayMs: number) => sleep(delayMs));

  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new Error('Transient database retry attempts must be a positive integer');
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === attempts || !isTransientDatabaseConnectionError(error)) throw error;

      const delayMs = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 0;
      options.onRetry?.(error, attempt + 1, delayMs);
      await wait(delayMs);
    }
  }

  throw new Error('Transient database retry loop exhausted unexpectedly');
}
