export const RECALL_REGIONAL_ORIGINS = [
  'https://us-east-1.recall.ai',
  'https://us-west-2.recall.ai',
  'https://eu-central-1.recall.ai',
  'https://ap-northeast-1.recall.ai',
] as const;

export type RecallRegionalOrigin = (typeof RECALL_REGIONAL_ORIGINS)[number];

export interface MeetingCaptureFoundationConfig {
  enabled: boolean;
  provider: 'recall';
  recallOrigin?: RecallRegionalOrigin;
  requestTimeoutMs: number;
  webhookToleranceSeconds: number;
  retentionHours: number;
  maxRetryAttempts: number;
  retryBaseDelayMs: number;
  adHocCapacityRetryDelayMs: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const DEFAULT_RETENTION_HOURS = 24;
const DEFAULT_MAX_RETRY_ATTEMPTS = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_AD_HOC_CAPACITY_RETRY_DELAY_MS = 30_000;

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function isRecallRegionalOrigin(value: string): value is RecallRegionalOrigin {
  return (RECALL_REGIONAL_ORIGINS as readonly string[]).includes(value);
}

export function createMeetingCaptureFoundationConfig(
  env: Readonly<Record<string, string | undefined>>,
): MeetingCaptureFoundationConfig {
  const configuredOrigin = env.RECALL_REGION_BASE_URL?.replace(/\/$/, '');

  return {
    enabled: env.MEETING_CAPTURE_ENABLED === 'true',
    provider: 'recall',
    recallOrigin:
      configuredOrigin && isRecallRegionalOrigin(configuredOrigin) ? configuredOrigin : undefined,
    requestTimeoutMs: parsePositiveInteger(env.RECALL_HTTP_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    webhookToleranceSeconds: parsePositiveInteger(
      env.RECALL_WEBHOOK_TOLERANCE_SECONDS,
      DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    ),
    retentionHours: parsePositiveInteger(
      env.RECALL_DEFAULT_RETENTION_HOURS,
      DEFAULT_RETENTION_HOURS,
    ),
    maxRetryAttempts: parsePositiveInteger(
      env.RECALL_MAX_RETRY_ATTEMPTS,
      DEFAULT_MAX_RETRY_ATTEMPTS,
    ),
    retryBaseDelayMs: parsePositiveInteger(
      env.RECALL_RETRY_BASE_DELAY_MS,
      DEFAULT_RETRY_BASE_DELAY_MS,
    ),
    adHocCapacityRetryDelayMs: parsePositiveInteger(
      env.RECALL_507_RETRY_DELAY_MS,
      DEFAULT_AD_HOC_CAPACITY_RETRY_DELAY_MS,
    ),
  };
}
