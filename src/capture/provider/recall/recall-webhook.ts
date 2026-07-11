import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  CaptureArtifactSnapshot,
  CaptureArtifactType,
  CaptureProviderEvent,
} from '../../contracts/capture.types';
import type {
  ProviderWebhookVerificationInput,
  VerifiedProviderWebhook,
} from '../meeting-capture-provider';
import {
  mapRecallArtifactStatus,
  mapRecallArtifactType,
  mapRecallAttemptStatus,
} from './recall-mappers';
import type { RecallStatusPayload, RecallWebhookEnvelope } from './recall.types';

interface RecallWebhookVerificationConfig {
  secret: string;
  toleranceSeconds: number;
}

interface RecallWebhookRotatingVerificationConfig {
  secrets: readonly string[];
  toleranceSeconds: number;
}

function headerValue(
  headers: ProviderWebhookVerificationInput['headers'],
  ...names: string[]
): string | undefined {
  const entries = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  for (const name of names) {
    const value = entries[name];
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.join(' ');
  }
  return undefined;
}

function parseWebhookSecret(secret: string): Buffer {
  if (!secret.startsWith('whsec_')) throw new Error('Invalid Recall webhook secret');
  const decoded = Buffer.from(secret.slice('whsec_'.length), 'base64');
  if (decoded.length === 0) throw new Error('Invalid Recall webhook secret');
  return decoded;
}

function signatures(value: string): string[] {
  return value
    .split(/\s+/)
    .map((entry) => entry.split(',', 2))
    .filter(([version, signature]) => version === 'v1' && Boolean(signature))
    .map(([, signature]) => signature);
}

function signatureMatches(expected: Buffer, candidate: string): boolean {
  try {
    const actual = Buffer.from(candidate, 'base64');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function verifyRecallWebhook(
  input: ProviderWebhookVerificationInput,
  config: RecallWebhookVerificationConfig,
): VerifiedProviderWebhook {
  const id = headerValue(input.headers, 'webhook-id', 'svix-id');
  const timestamp = headerValue(input.headers, 'webhook-timestamp', 'svix-timestamp');
  const signature = headerValue(input.headers, 'webhook-signature', 'svix-signature');
  if (!id || !timestamp || !signature) throw new Error('Missing Recall webhook signature headers');

  const timestampSeconds = Number(timestamp);
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (!Number.isSafeInteger(timestampSeconds)) throw new Error('Invalid Recall webhook timestamp');
  if (Math.abs(nowSeconds - timestampSeconds) > config.toleranceSeconds) {
    throw new Error('Recall webhook timestamp is outside the allowed tolerance');
  }

  const expected = createHmac('sha256', parseWebhookSecret(config.secret))
    .update(`${id}.${timestamp}.`)
    .update(input.rawBody)
    .digest();

  if (!signatures(signature).some((candidate) => signatureMatches(expected, candidate))) {
    throw new Error('Invalid Recall webhook signature');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(input.rawBody.toString('utf8')) as unknown;
  } catch {
    throw new Error('Invalid Recall webhook JSON');
  }

  return { id, timestamp, payload };
}

/**
 * Verifies every active secret during a rotation window. Deliberately does not
 * reveal which secret matched and does not short-circuit between secrets.
 */
export function verifyRecallWebhookWithSecrets(
  input: ProviderWebhookVerificationInput,
  config: RecallWebhookRotatingVerificationConfig,
): VerifiedProviderWebhook {
  if (config.secrets.length === 0) throw new Error('Recall webhook secret is not configured');

  let verified: VerifiedProviderWebhook | undefined;
  let invalidConfiguration = false;
  for (const secret of config.secrets) {
    try {
      const candidate = verifyRecallWebhook(input, {
        secret,
        toleranceSeconds: config.toleranceSeconds,
      });
      verified ??= candidate;
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid Recall webhook secret') {
        invalidConfiguration = true;
      }
    }
  }

  if (invalidConfiguration) throw new RecallWebhookConfigurationError();
  if (!verified) throw new Error('Invalid Recall webhook signature');
  return verified;
}

export class RecallWebhookConfigurationError extends Error {
  constructor() {
    super('Recall webhook secrets are invalid');
    this.name = 'RecallWebhookConfigurationError';
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function eventStatus(payload: RecallWebhookEnvelope): RecallStatusPayload {
  return payload.data?.data ?? payload.data?.status ?? {};
}

function eventTimestamp(status: RecallStatusPayload, fallback: string): string {
  const value = stringValue(status.updated_at);
  return value && Number.isFinite(Date.parse(value)) ? value : fallback;
}

function artifactDescriptor(
  payload: RecallWebhookEnvelope,
  event: string,
): { id?: string; type: CaptureArtifactType; recordingId?: string } | null {
  const data = payload.data;
  if (!data) return null;
  if (event.startsWith('transcript.')) {
    return {
      id: stringValue(data.transcript?.id),
      type: 'TRANSCRIPT',
      recordingId: stringValue(data.recording?.id),
    };
  }
  if (event.startsWith('recording.')) {
    return { id: stringValue(data.recording?.id), type: 'UNKNOWN' };
  }
  if (event.startsWith('participant_events.')) {
    return {
      id: stringValue(data.participant_events?.id),
      type: 'PARTICIPANT_EVENTS',
      recordingId: stringValue(data.recording?.id),
    };
  }
  if (event.startsWith('video_mixed.')) {
    return {
      id: stringValue(data.video_mixed?.id),
      type: 'VIDEO_MIXED',
      recordingId: stringValue(data.recording?.id),
    };
  }
  if (event.startsWith('audio_mixed.')) {
    return {
      id: stringValue(data.audio_mixed?.id),
      type: 'AUDIO_MIXED',
      recordingId: stringValue(data.recording?.id),
    };
  }
  return null;
}

export function normalizeRecallWebhook(webhook: VerifiedProviderWebhook): CaptureProviderEvent {
  const payload =
    webhook.payload && typeof webhook.payload === 'object'
      ? (webhook.payload as RecallWebhookEnvelope)
      : {};
  const event = stringValue(payload.event) ?? 'unknown';
  const providerAttemptId = stringValue(payload.data?.bot?.id) ?? 'unknown';
  const status = eventStatus(payload);
  const rawCode = stringValue(status.code) ?? event.split('.').at(-1) ?? 'unknown';
  const rawSubCode = stringValue(status.sub_code);
  const occurredAt = eventTimestamp(
    status,
    new Date(Number(webhook.timestamp) * 1000).toISOString(),
  );

  if (event.startsWith('bot.')) {
    const eventCode = event.slice('bot.'.length);
    return {
      id: webhook.id,
      provider: 'recall',
      providerAttemptId,
      kind: 'ATTEMPT_STATUS',
      occurredAt,
      status: mapRecallAttemptStatus(eventCode),
      rawCode: eventCode,
      ...(rawSubCode ? { rawSubCode } : {}),
    };
  }

  const descriptor = artifactDescriptor(payload, event);
  if (descriptor?.id) {
    const artifactCode = event.split('.').at(-1) ?? rawCode;
    const artifact: CaptureArtifactSnapshot = {
      id: `${descriptor.type}:${descriptor.id}`,
      providerArtifactId: descriptor.id,
      ...(descriptor.recordingId ? { providerRecordingId: descriptor.recordingId } : {}),
      type:
        descriptor.type === 'UNKNOWN'
          ? mapRecallArtifactType(event.split('.')[0])
          : descriptor.type,
      status: mapRecallArtifactStatus(artifactCode),
      occurredAt,
      rawCode: artifactCode,
      ...(rawSubCode ? { rawSubCode } : {}),
    };
    return {
      id: webhook.id,
      provider: 'recall',
      providerAttemptId,
      kind: 'ARTIFACT_STATUS',
      occurredAt,
      artifact,
    };
  }

  return {
    id: webhook.id,
    provider: 'recall',
    providerAttemptId,
    kind: 'UNKNOWN',
    occurredAt,
    rawCode: event,
    ...(rawSubCode ? { rawSubCode } : {}),
  };
}
