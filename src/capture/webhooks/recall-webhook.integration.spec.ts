import { createHmac } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { InternalAuthGuard } from '../../common/guards/internal-auth.guard';
import { CAPTURE_WEBHOOK_STORE } from '../persistence/capture-persistence.types';
import { RecallWebhookController } from './recall-webhook.controller';
import { registerRecallWebhookRawBody } from './recall-webhook.raw-body';
import {
  CAPTURE_WEBHOOK_CONFIG,
  MAX_CAPTURE_WEBHOOK_BODY_BYTES,
  RecallWebhookService,
  type CaptureWebhookRuntimeConfig,
} from './recall-webhook.service';

const secretBytes = Buffer.from('capture-integration-secret');
const secret = `whsec_${secretBytes.toString('base64')}`;

function signedHeaders(rawBody: Buffer, id: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secretBytes)
    .update(`${id}.${timestamp}.`)
    .update(rawBody)
    .digest('base64');
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${signature}`,
  };
}

function exactSizedBody(size: number): Buffer {
  const prefix = '{"event":"bot.done","data":{"bot":{"id":"bot_1"}},"padding":"';
  const suffix = '"}';
  return Buffer.from(prefix + 'x'.repeat(size - Buffer.byteLength(prefix) - 2) + suffix);
}

async function createWebhookApp(maxBodyBytes: number) {
  const store = { ingestVerifiedWebhook: jest.fn().mockResolvedValue({ status: 'accepted' }) };
  const config: CaptureWebhookRuntimeConfig = {
    enabled: true,
    secrets: [secret],
    toleranceSeconds: 300,
    maxBodyBytes,
    maxInFlight: 8,
  };
  const moduleRef = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot([
        { name: 'short', ttl: 60_000, limit: 1 },
        { name: 'medium', ttl: 60_000, limit: 1 },
        { name: 'long', ttl: 60_000, limit: 1 },
      ]),
    ],
    controllers: [RecallWebhookController],
    providers: [
      RecallWebhookService,
      { provide: CAPTURE_WEBHOOK_CONFIG, useValue: config },
      { provide: CAPTURE_WEBHOOK_STORE, useValue: store },
      { provide: APP_GUARD, useClass: InternalAuthGuard },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  registerRecallWebhookRawBody(app, config);
  app.useBodyParser('json', { limit: '50mb' });
  await app.init();
  return { app, store };
}

describe('Recall webhook HTTP boundary', () => {
  let app: INestApplication;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('preserves whitespace-sensitive raw bytes on the gateway path and avoids proxy-IP 429s', async () => {
    const fixture = await createWebhookApp(2_048);
    app = fixture.app;
    const rawBody = Buffer.from(
      '{\n  "event": "bot.done",\n  "data": { "bot": { "id": "bot_gateway" } }\n}\n',
    );

    for (let index = 0; index < 3; index += 1) {
      await request(app.getHttpServer())
        .post(`/capture/webhooks/recall?forwardedBy=gateway&attempt=${index}`)
        .set('content-type', 'application/json')
        .set(signedHeaders(rawBody, `msg_gateway_${index}`))
        .send(rawBody.toString('utf8'))
        .expect(202);
    }

    expect(fixture.store.ingestVerifiedWebhook).toHaveBeenCalledTimes(3);
    expect(fixture.store.ingestVerifiedWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ providerAttemptId: 'bot_gateway' }),
    );
  });

  it('does not make deeper suffixes public routes', async () => {
    const fixture = await createWebhookApp(2_048);
    app = fixture.app;
    const rawBody = Buffer.from('{"event":"bot.done","data":{"bot":{"id":"bot_1"}}}');
    await request(app.getHttpServer())
      .post('/capture/webhooks/recall/deeper')
      .set('content-type', 'application/json')
      .set(signedHeaders(rawBody, 'msg_deeper'))
      .send(rawBody.toString('utf8'))
      .expect(404);
    expect(fixture.store.ingestVerifiedWebhook).not.toHaveBeenCalled();
  });

  it('uses the same configured lower and higher body caps in parser and service', async () => {
    let fixture = await createWebhookApp(1_024);
    app = fixture.app;
    const largeBody = Buffer.from(
      JSON.stringify({
        event: 'bot.done',
        data: { bot: { id: 'bot_1' } },
        padding: 'x'.repeat(1_100),
      }),
    );
    await request(app.getHttpServer())
      .post('/capture/webhooks/recall')
      .set('content-type', 'application/json')
      .set(signedHeaders(largeBody, 'msg_small_cap'))
      .send(largeBody.toString('utf8'))
      .expect(413);
    expect(fixture.store.ingestVerifiedWebhook).not.toHaveBeenCalled();
    await app.close();

    fixture = await createWebhookApp(2_048);
    app = fixture.app;
    await request(app.getHttpServer())
      .post('/capture/webhooks/recall')
      .set('content-type', 'application/json')
      .set(signedHeaders(largeBody, 'msg_large_cap'))
      .send(largeBody.toString('utf8'))
      .expect(202);
    expect(fixture.store.ingestVerifiedWebhook).toHaveBeenCalledTimes(1);
  });

  it('accepts exactly 262144 bytes and rejects one byte more at the shared parser cap', async () => {
    const fixture = await createWebhookApp(MAX_CAPTURE_WEBHOOK_BODY_BYTES);
    app = fixture.app;
    const exactBody = exactSizedBody(MAX_CAPTURE_WEBHOOK_BODY_BYTES);
    expect(exactBody).toHaveLength(262_144);
    await request(app.getHttpServer())
      .post('/capture/webhooks/recall')
      .set('content-type', 'application/json')
      .set(signedHeaders(exactBody, 'msg_exact_cap'))
      .send(exactBody.toString('utf8'))
      .expect(202);

    const oversizedBody = exactSizedBody(MAX_CAPTURE_WEBHOOK_BODY_BYTES + 1);
    await request(app.getHttpServer())
      .post('/capture/webhooks/recall')
      .set('content-type', 'application/json')
      .set(signedHeaders(oversizedBody, 'msg_over_cap'))
      .send(oversizedBody.toString('utf8'))
      .expect(413);
    expect(fixture.store.ingestVerifiedWebhook).toHaveBeenCalledTimes(1);
  });
});
