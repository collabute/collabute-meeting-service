import { createHmac } from 'node:crypto';
import {
  recallBotWebhookFixture,
  RECALL_FIXTURE_SECRET_BYTES,
  RECALL_FIXTURE_WEBHOOK_SECRET,
  signedRecallWebhookFixture,
} from './fixtures/recall.fixtures';
import {
  normalizeRecallWebhook,
  verifyRecallWebhook,
  verifyRecallWebhookWithSecrets,
} from './recall-webhook';

const now = new Date('2026-07-10T10:20:00.000Z');
const nowSeconds = Math.floor(now.getTime() / 1000);

describe('Recall webhook verification', () => {
  it('verifies the raw body and accepts any matching v1 signature', () => {
    const fixture = signedRecallWebhookFixture(
      recallBotWebhookFixture('bot.in_call_recording', 'in_call_recording', now.toISOString()),
      { timestamp: nowSeconds, extraSignature: Buffer.alloc(32).toString('base64') },
    );

    const verified = verifyRecallWebhook(
      { ...fixture, now },
      { secret: RECALL_FIXTURE_WEBHOOK_SECRET, toleranceSeconds: 300 },
    );

    expect(verified.id).toBe('msg_fixture_1');
  });

  it('supports legacy svix header names', () => {
    const payload = recallBotWebhookFixture('bot.done', 'done', now.toISOString());
    const id = 'msg_svix';
    const timestamp = String(nowSeconds);
    const rawBody = Buffer.from(JSON.stringify(payload));
    const signature = createHmac('sha256', RECALL_FIXTURE_SECRET_BYTES)
      .update(`${id}.${timestamp}.`)
      .update(rawBody)
      .digest('base64');

    expect(
      verifyRecallWebhook(
        {
          rawBody,
          headers: {
            'svix-id': id,
            'svix-timestamp': timestamp,
            'svix-signature': `v1,${signature}`,
          },
          now,
        },
        { secret: RECALL_FIXTURE_WEBHOOK_SECRET, toleranceSeconds: 300 },
      ).id,
    ).toBe(id);
  });

  it('rejects stale, modified, and malformed webhooks', () => {
    const fixture = signedRecallWebhookFixture({}, { timestamp: nowSeconds - 301 });
    expect(() =>
      verifyRecallWebhook(
        { ...fixture, now },
        { secret: RECALL_FIXTURE_WEBHOOK_SECRET, toleranceSeconds: 300 },
      ),
    ).toThrow('outside the allowed tolerance');

    const current = signedRecallWebhookFixture({}, { timestamp: nowSeconds });
    expect(() =>
      verifyRecallWebhook(
        { ...current, rawBody: Buffer.from('{"modified":true}'), now },
        { secret: RECALL_FIXTURE_WEBHOOK_SECRET, toleranceSeconds: 300 },
      ),
    ).toThrow('Invalid Recall webhook signature');
  });

  it('supports current and previous secrets without disclosing the match', () => {
    const fixture = signedRecallWebhookFixture({}, { timestamp: nowSeconds });
    const futureSecret = `whsec_${Buffer.from('future-secret').toString('base64')}`;
    expect(
      verifyRecallWebhookWithSecrets(
        { ...fixture, now },
        {
          secrets: [futureSecret, RECALL_FIXTURE_WEBHOOK_SECRET],
          toleranceSeconds: 300,
        },
      ).id,
    ).toBe('msg_fixture_1');
    expect(() =>
      verifyRecallWebhookWithSecrets(
        { ...fixture, now },
        { secrets: [futureSecret], toleranceSeconds: 300 },
      ),
    ).toThrow('Invalid Recall webhook signature');
  });
});

describe('Recall webhook normalization', () => {
  it.each([
    ['bot.joining_call', 'JOINING'],
    ['bot.in_waiting_room', 'WAITING_ROOM'],
    ['bot.in_call_not_recording', 'IN_CALL_NOT_RECORDING'],
    ['bot.recording_permission_allowed', 'RECORDING_PERMISSION_ALLOWED'],
    ['bot.in_call_recording', 'RECORDING'],
    ['bot.call_ended', 'CALL_ENDED'],
    ['bot.done', 'DONE'],
    ['bot.fatal', 'FAILED'],
  ] as const)('maps %s to %s', (eventName, expected) => {
    const event = normalizeRecallWebhook({
      id: `msg-${eventName}`,
      timestamp: String(nowSeconds),
      payload: recallBotWebhookFixture(
        eventName,
        eventName.slice('bot.'.length),
        now.toISOString(),
      ),
    });

    expect(event).toMatchObject({ kind: 'ATTEMPT_STATUS', status: expected });
  });

  it('retains unknown bot states without throwing', () => {
    const event = normalizeRecallWebhook({
      id: 'msg-future',
      timestamp: String(nowSeconds),
      payload: recallBotWebhookFixture(
        'bot.future_status',
        'future_status',
        now.toISOString(),
        'future_sub_code',
      ),
    });

    expect(event).toMatchObject({
      kind: 'ATTEMPT_STATUS',
      status: 'UNKNOWN',
      rawCode: 'future_status',
      rawSubCode: 'future_sub_code',
    });
  });

  it('normalizes finalized transcript artifacts independently of bot status', () => {
    const event = normalizeRecallWebhook({
      id: 'msg-transcript',
      timestamp: String(nowSeconds),
      payload: {
        event: 'transcript.done',
        data: {
          data: { code: 'done', updated_at: now.toISOString() },
          bot: { id: 'bot-1' },
          recording: { id: 'recording-1' },
          transcript: { id: 'transcript-1' },
        },
      },
    });

    expect(event).toMatchObject({
      kind: 'ARTIFACT_STATUS',
      artifact: {
        providerArtifactId: 'transcript-1',
        providerRecordingId: 'recording-1',
        type: 'TRANSCRIPT',
        status: 'AVAILABLE',
      },
    });
  });
});
