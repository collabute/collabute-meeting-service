import type { CaptureProviderEvent } from '../contracts/capture.types';

export interface VerifiedCaptureWebhookInput {
  provider: string;
  providerEventId: string;
  providerAttemptId: string;
  eventType: string;
  signatureTimestamp: Date;
  payload: Record<string, unknown>;
  payloadSha256: string;
  event: CaptureProviderEvent;
}

export type CaptureWebhookIngestResult =
  | { status: 'accepted'; webhookEventId: string }
  | { status: 'duplicate' }
  | { status: 'ignored'; webhookEventId: string };

export interface CaptureWebhookStore {
  ingestVerifiedWebhook(input: VerifiedCaptureWebhookInput): Promise<CaptureWebhookIngestResult>;
}

export const CAPTURE_WEBHOOK_STORE = Symbol('CAPTURE_WEBHOOK_STORE');

export class CaptureAttemptNotFoundError extends Error {
  constructor() {
    super('Capture provider attempt is not registered');
  }
}
