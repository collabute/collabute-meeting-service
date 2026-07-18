import type {
  CaptureArtifactSnapshot,
  CaptureAttemptSnapshot,
  CapturePlatform,
  CaptureProviderEvent,
  CaptureProviderName,
} from '../contracts/capture.types';

export interface CreateCaptureInput {
  meetingUrl: string;
  platform: CapturePlatform;
  botName: string;
  metadata: Readonly<Record<string, string>>;
  retentionHours: number;
  idempotencyKey: string;
  captureVideo?: boolean;
}

export interface CreateScheduledCaptureInput extends CreateCaptureInput {
  joinAt: string;
}

export interface UpdateScheduledCaptureInput {
  providerAttemptId: string;
  meetingUrl?: string;
  botName?: string;
  joinAt?: string;
  metadata?: Readonly<Record<string, string>>;
  retentionHours?: number;
  idempotencyKey: string;
}

export interface VerifiedProviderWebhook {
  id: string;
  timestamp: string;
  payload: unknown;
}

export interface ProviderWebhookVerificationInput {
  rawBody: Buffer;
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  now?: Date;
}

export type CaptureAttemptLookupOutcome =
  | { kind: 'not_found'; localCaptureId: string }
  | { kind: 'found'; localCaptureId: string; attempt: CaptureAttemptSnapshot }
  | {
      kind: 'ambiguous';
      localCaptureId: string;
      providerAttemptIds: readonly string[];
    }
  | {
      kind: 'provider_failure';
      localCaptureId: string;
      operation: string;
      status?: number;
      retryable: boolean;
    };

/** Optional provider capability used to reconcile an uncertain create safely. */
export interface MeetingCaptureAttemptLookup {
  findByLocalCaptureId(localCaptureId: string): Promise<CaptureAttemptLookupOutcome>;
}

export interface MeetingCaptureProvider {
  readonly name: CaptureProviderName;

  createScheduled(input: CreateScheduledCaptureInput): Promise<CaptureAttemptSnapshot>;
  createAdHoc(input: CreateCaptureInput): Promise<CaptureAttemptSnapshot>;
  updateScheduled(input: UpdateScheduledCaptureInput): Promise<CaptureAttemptSnapshot>;
  cancelScheduled(providerAttemptId: string, idempotencyKey: string): Promise<void>;
  removeFromCall(providerAttemptId: string, idempotencyKey: string): Promise<void>;
  getAttempt(providerAttemptId: string): Promise<CaptureAttemptSnapshot>;
  getArtifacts(providerAttemptId: string): Promise<readonly CaptureArtifactSnapshot[]>;
  deleteMedia(providerAttemptId: string, idempotencyKey: string): Promise<void>;
  verifyWebhook(input: ProviderWebhookVerificationInput): VerifiedProviderWebhook;
  normalizeWebhook(webhook: VerifiedProviderWebhook): CaptureProviderEvent;
}
