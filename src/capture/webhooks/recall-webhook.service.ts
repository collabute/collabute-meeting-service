import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ProviderWebhookVerificationInput } from '../provider/meeting-capture-provider';
import {
  normalizeRecallWebhook,
  RecallWebhookConfigurationError,
  verifyRecallWebhookWithSecrets,
} from '../provider/recall/recall-webhook';
import {
  CAPTURE_WEBHOOK_STORE,
  CaptureAttemptNotFoundError,
  type CaptureWebhookStore,
} from '../persistence/capture-persistence.types';

export const CAPTURE_WEBHOOK_CONFIG = Symbol('CAPTURE_WEBHOOK_CONFIG');

export interface CaptureWebhookRuntimeConfig {
  enabled: boolean;
  secrets: readonly string[];
  toleranceSeconds: number;
  maxBodyBytes: number;
  maxInFlight: number;
}

export const DEFAULT_CAPTURE_WEBHOOK_BODY_BYTES = 262_144;
export const MIN_CAPTURE_WEBHOOK_BODY_BYTES = 1_024;
export const MAX_CAPTURE_WEBHOOK_BODY_BYTES = 262_144;

export interface CaptureWebhookAdmissionMetrics {
  inFlight: number;
  admitted: number;
  capacityRejected: number;
}

@Injectable()
export class RecallWebhookService {
  private inFlight = 0;
  private admitted = 0;
  private capacityRejected = 0;

  constructor(
    @Inject(CAPTURE_WEBHOOK_CONFIG) private readonly config: CaptureWebhookRuntimeConfig,
    @Inject(CAPTURE_WEBHOOK_STORE) private readonly store: CaptureWebhookStore,
  ) {}

  async ingest(rawBody: Buffer, headers: ProviderWebhookVerificationInput['headers']) {
    if (!this.config.enabled) return { status: 'disabled' as const };
    if (this.config.secrets.length === 0)
      throw new ServiceUnavailableException('Recall webhook is not configured');
    if (rawBody.length > this.config.maxBodyBytes) {
      throw new PayloadTooLargeException('Recall webhook body exceeds the configured limit');
    }

    let verified;
    try {
      verified = verifyRecallWebhookWithSecrets(
        { rawBody, headers },
        { secrets: this.config.secrets, toleranceSeconds: this.config.toleranceSeconds },
      );
    } catch (error) {
      if (error instanceof RecallWebhookConfigurationError) {
        throw new ServiceUnavailableException('Recall webhook is not configured');
      }
      throw new UnauthorizedException('Invalid Recall webhook');
    }

    const event = normalizeRecallWebhook(verified);
    const payload =
      verified.payload && typeof verified.payload === 'object' && !Array.isArray(verified.payload)
        ? (verified.payload as Record<string, unknown>)
        : {};
    const eventType = typeof payload.event === 'string' ? payload.event : 'unknown';

    // The shared proxy-IP throttle is skipped only for this signed handler.
    // After signature verification, a bounded in-flight admission policy protects
    // storage while allowing normal provider bursts to avoid false 429 responses.
    if (this.inFlight >= this.config.maxInFlight) {
      this.capacityRejected += 1;
      throw new ServiceUnavailableException('Recall webhook storage is temporarily busy');
    }
    this.inFlight += 1;
    this.admitted += 1;
    try {
      return await this.store.ingestVerifiedWebhook({
        provider: 'recall',
        providerEventId: verified.id,
        providerAttemptId: event.providerAttemptId,
        eventType,
        signatureTimestamp: new Date(Number(verified.timestamp) * 1000),
        payload,
        payloadSha256: createHash('sha256').update(rawBody).digest('hex'),
        event,
      });
    } catch (error) {
      if (error instanceof CaptureAttemptNotFoundError) {
        throw new ServiceUnavailableException('Capture attempt is not registered yet');
      }
      throw error;
    } finally {
      this.inFlight -= 1;
    }
  }

  admissionMetrics(): Readonly<CaptureWebhookAdmissionMetrics> {
    return {
      inFlight: this.inFlight,
      admitted: this.admitted,
      capacityRejected: this.capacityRejected,
    };
  }
}

export function captureWebhookConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CaptureWebhookRuntimeConfig {
  const maxBodyBytes = Number.parseInt(env.RECALL_WEBHOOK_MAX_BODY_BYTES ?? '', 10);
  const toleranceSeconds = Number.parseInt(env.RECALL_WEBHOOK_TOLERANCE_SECONDS ?? '', 10);
  const maxInFlight = Number.parseInt(env.RECALL_WEBHOOK_MAX_IN_FLIGHT ?? '', 10);
  const secrets = [env.RECALL_WEBHOOK_SECRET, env.RECALL_WEBHOOK_PREVIOUS_SECRET]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  if (Number.isSafeInteger(maxBodyBytes) && maxBodyBytes > MAX_CAPTURE_WEBHOOK_BODY_BYTES) {
    throw new Error(
      `RECALL_WEBHOOK_MAX_BODY_BYTES cannot exceed ${MAX_CAPTURE_WEBHOOK_BODY_BYTES}`,
    );
  }
  return {
    enabled: env.MEETING_CAPTURE_ENABLED === 'true',
    secrets: [...new Set(secrets)],
    toleranceSeconds:
      Number.isSafeInteger(toleranceSeconds) && toleranceSeconds > 0 ? toleranceSeconds : 300,
    maxBodyBytes:
      Number.isSafeInteger(maxBodyBytes) &&
      maxBodyBytes >= MIN_CAPTURE_WEBHOOK_BODY_BYTES &&
      maxBodyBytes <= MAX_CAPTURE_WEBHOOK_BODY_BYTES
        ? maxBodyBytes
        : DEFAULT_CAPTURE_WEBHOOK_BODY_BYTES,
    maxInFlight:
      Number.isSafeInteger(maxInFlight) && maxInFlight > 0 && maxInFlight <= 256 ? maxInFlight : 64,
  };
}
