import { createHmac } from 'node:crypto';
import {
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { CaptureAttemptNotFoundError } from '../persistence/capture-persistence.types';
import {
  MAX_CAPTURE_WEBHOOK_BODY_BYTES,
  RecallWebhookService,
  captureWebhookConfigFromEnv,
  type CaptureWebhookRuntimeConfig,
} from './recall-webhook.service';

const secretBytes = Buffer.from('capture-webhook-test-secret');
const secret = `whsec_${secretBytes.toString('base64')}`;

function signedFixture(payload: Record<string, unknown>, timestamp = 1_750_000_000) {
  const id = 'msg_fixture_1';
  const rawBody = Buffer.from(JSON.stringify(payload));
  const signature = createHmac('sha256', secretBytes)
    .update(`${id}.${timestamp}.`)
    .update(rawBody)
    .digest('base64');
  return {
    rawBody,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${signature}`,
    },
  };
}

describe('RecallWebhookService', () => {
  const config: CaptureWebhookRuntimeConfig = {
    enabled: true,
    secrets: [secret],
    toleranceSeconds: 300,
    maxBodyBytes: 262_144,
    maxInFlight: 64,
  };
  const store = { ingestVerifiedWebhook: jest.fn() };
  let service: RecallWebhookService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new RecallWebhookService(config, store);
    jest.useFakeTimers().setSystemTime(new Date(1_750_000_000 * 1000));
  });

  afterEach(() => jest.useRealTimers());

  it('verifies the raw body and resolves tenancy only from provider attempt identity', async () => {
    store.ingestVerifiedWebhook.mockResolvedValue({ status: 'accepted', webhookEventId: 'wh_1' });
    const fixture = signedFixture({
      event: 'bot.in_call_recording',
      data: { bot: { id: 'bot_stored_identity', metadata: { organizationId: 'untrusted' } } },
    });

    await expect(service.ingest(fixture.rawBody, fixture.headers)).resolves.toEqual({
      status: 'accepted',
      webhookEventId: 'wh_1',
    });
    expect(store.ingestVerifiedWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'recall',
        providerAttemptId: 'bot_stored_identity',
        providerEventId: 'msg_fixture_1',
      }),
    );
    expect(store.ingestVerifiedWebhook.mock.calls[0][0]).not.toHaveProperty('organizationId');
  });

  it('rejects signature failures before persistence or JSON business processing', async () => {
    const fixture = signedFixture({ event: 'bot.done', data: { bot: { id: 'bot_1' } } });
    fixture.rawBody[0] = 0x20;
    await expect(service.ingest(fixture.rawBody, fixture.headers)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(store.ingestVerifiedWebhook).not.toHaveBeenCalled();
  });

  it('returns disabled without touching persistence and bounds raw body size', async () => {
    const disabled = new RecallWebhookService({ ...config, enabled: false }, store);
    await expect(disabled.ingest(Buffer.from('{}'), {})).resolves.toEqual({ status: 'disabled' });
    const fixture = signedFixture({ event: 'unknown' });
    const bounded = new RecallWebhookService({ ...config, maxBodyBytes: 1 }, store);
    await expect(bounded.ingest(fixture.rawBody, fixture.headers)).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );
  });

  it('accepts the gateway maximum body cap and fails startup config above it', () => {
    expect(
      captureWebhookConfigFromEnv({
        RECALL_WEBHOOK_MAX_BODY_BYTES: String(MAX_CAPTURE_WEBHOOK_BODY_BYTES),
      }).maxBodyBytes,
    ).toBe(262_144);
    expect(() =>
      captureWebhookConfigFromEnv({
        RECALL_WEBHOOK_MAX_BODY_BYTES: String(MAX_CAPTURE_WEBHOOK_BODY_BYTES + 1),
      }),
    ).toThrow('RECALL_WEBHOOK_MAX_BODY_BYTES cannot exceed 262144');
  });

  it('accepts current and previous secrets during overlap, then rejects the removed secret', async () => {
    const nextSecretBytes = Buffer.from('capture-webhook-next-secret');
    const nextSecret = `whsec_${nextSecretBytes.toString('base64')}`;
    const fixture = signedFixture({ event: 'bot.done', data: { bot: { id: 'bot_1' } } });
    store.ingestVerifiedWebhook.mockResolvedValue({ status: 'accepted', webhookEventId: 'wh_1' });

    const overlap = new RecallWebhookService({ ...config, secrets: [nextSecret, secret] }, store);
    await expect(overlap.ingest(fixture.rawBody, fixture.headers)).resolves.toMatchObject({
      status: 'accepted',
    });

    const afterRemoval = new RecallWebhookService({ ...config, secrets: [nextSecret] }, store);
    await expect(afterRemoval.ingest(fixture.rawBody, fixture.headers)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('bounds post-verification persistence concurrency with retryable 503 metrics', async () => {
    const fixture = signedFixture({ event: 'bot.done', data: { bot: { id: 'bot_1' } } });
    let release: (() => void) | undefined;
    store.ingestVerifiedWebhook.mockImplementation(
      () => new Promise((resolve) => (release = () => resolve({ status: 'accepted' }))),
    );
    const bounded = new RecallWebhookService({ ...config, maxInFlight: 1 }, store);
    const first = bounded.ingest(fixture.rawBody, fixture.headers);
    await expect(bounded.ingest(fixture.rawBody, fixture.headers)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(bounded.admissionMetrics()).toEqual({ inFlight: 1, admitted: 1, capacityRejected: 1 });
    release?.();
    await first;
    expect(bounded.admissionMetrics().inFlight).toBe(0);
  });

  it('preserves duplicate and unknown-event outcomes as safe 2xx payloads', async () => {
    const fixture = signedFixture({ event: 'brand_new.event', data: { bot: { id: 'bot_1' } } });
    store.ingestVerifiedWebhook.mockResolvedValueOnce({ status: 'duplicate' });
    await expect(service.ingest(fixture.rawBody, fixture.headers)).resolves.toEqual({
      status: 'duplicate',
    });
    store.ingestVerifiedWebhook.mockResolvedValueOnce({
      status: 'ignored',
      webhookEventId: 'wh_2',
    });
    await expect(service.ingest(fixture.rawBody, fixture.headers)).resolves.toEqual({
      status: 'ignored',
      webhookEventId: 'wh_2',
    });
  });

  it('asks Recall to retry when the stored bot identity is not registered yet', async () => {
    const fixture = signedFixture({ event: 'bot.done', data: { bot: { id: 'bot_missing' } } });
    store.ingestVerifiedWebhook.mockRejectedValue(new CaptureAttemptNotFoundError());
    await expect(service.ingest(fixture.rawBody, fixture.headers)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
