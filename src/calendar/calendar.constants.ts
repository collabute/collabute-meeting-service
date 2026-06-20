export const CALENDAR_FRESHNESS = {
  generalMaxStalenessMs: 5 * 60 * 1000,
  scheduleQuestionMaxStalenessMs: 2 * 60 * 1000,
  reminderMaxStalenessMs: 60 * 1000,
  watchRenewalBufferMs: 24 * 60 * 60 * 1000,
  syncRetryDelayMs: 30 * 1000,
  webhookTtlSeconds: 7 * 24 * 60 * 60,
  outlookWebhookTtlSeconds: 3 * 24 * 60 * 60,
} as const;
