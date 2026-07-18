import type { NestExpressApplication } from '@nestjs/platform-express';
import { raw as rawBodyParser } from 'express';
import type { CaptureWebhookRuntimeConfig } from './recall-webhook.service';

export const RECALL_WEBHOOK_PATH = '/capture/webhooks/recall';

export function registerRecallWebhookRawBody(
  app: NestExpressApplication,
  config: Pick<CaptureWebhookRuntimeConfig, 'maxBodyBytes'>,
): void {
  app.use(
    RECALL_WEBHOOK_PATH,
    rawBodyParser({ type: 'application/json', limit: config.maxBodyBytes }),
  );
}
