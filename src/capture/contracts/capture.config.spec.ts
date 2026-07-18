import { createMeetingCaptureFoundationConfig, isRecallRegionalOrigin } from './capture.config';

describe('meeting capture foundation config', () => {
  it('defaults disabled and does not invent credentials or an origin', () => {
    expect(createMeetingCaptureFoundationConfig({})).toEqual({
      enabled: false,
      provider: 'recall',
      recallOrigin: undefined,
      requestTimeoutMs: 10_000,
      webhookToleranceSeconds: 300,
      retentionHours: 24,
      maxRetryAttempts: 2,
      retryBaseDelayMs: 500,
      adHocCapacityRetryDelayMs: 30_000,
    });
  });

  it('accepts only pinned Recall regional origins', () => {
    expect(isRecallRegionalOrigin('https://eu-central-1.recall.ai')).toBe(true);
    expect(isRecallRegionalOrigin('https://recall.ai.evil.invalid')).toBe(false);

    const config = createMeetingCaptureFoundationConfig({
      MEETING_CAPTURE_ENABLED: 'true',
      RECALL_REGION_BASE_URL: 'https://us-west-2.recall.ai/',
      RECALL_HTTP_TIMEOUT_MS: '2500',
      RECALL_WEBHOOK_TOLERANCE_SECONDS: '60',
      RECALL_DEFAULT_RETENTION_HOURS: '48',
      RECALL_MAX_RETRY_ATTEMPTS: '3',
      RECALL_RETRY_BASE_DELAY_MS: '250',
      RECALL_507_RETRY_DELAY_MS: '31000',
    });

    expect(config).toMatchObject({
      enabled: true,
      recallOrigin: 'https://us-west-2.recall.ai',
      requestTimeoutMs: 2500,
      webhookToleranceSeconds: 60,
      retentionHours: 48,
      maxRetryAttempts: 3,
      retryBaseDelayMs: 250,
      adHocCapacityRetryDelayMs: 31_000,
    });
  });
});
