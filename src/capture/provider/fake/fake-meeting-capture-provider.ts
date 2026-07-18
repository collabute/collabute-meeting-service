import type {
  CaptureArtifactSnapshot,
  CaptureAttemptSnapshot,
  CaptureProviderEvent,
} from '../../contracts/capture.types';
import type {
  CreateCaptureInput,
  CreateScheduledCaptureInput,
  MeetingCaptureProvider,
  ProviderWebhookVerificationInput,
  UpdateScheduledCaptureInput,
  VerifiedProviderWebhook,
} from '../meeting-capture-provider';

export class FakeMeetingCaptureProvider implements MeetingCaptureProvider {
  readonly name = 'fake' as const;
  private sequence = 0;
  private readonly attempts = new Map<string, CaptureAttemptSnapshot>();

  createScheduled(input: CreateScheduledCaptureInput): Promise<CaptureAttemptSnapshot> {
    return Promise.resolve(this.create(input, input.joinAt));
  }

  createAdHoc(input: CreateCaptureInput): Promise<CaptureAttemptSnapshot> {
    return Promise.resolve(this.create(input));
  }

  updateScheduled(input: UpdateScheduledCaptureInput): Promise<CaptureAttemptSnapshot> {
    const attempt = this.required(input.providerAttemptId);
    const updated: CaptureAttemptSnapshot = {
      ...attempt,
      ...(input.joinAt ? { joinAt: input.joinAt } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      occurredAt: new Date(this.sequence * 1000).toISOString(),
    };
    this.attempts.set(input.providerAttemptId, updated);
    return Promise.resolve(updated);
  }

  cancelScheduled(providerAttemptId: string, _idempotencyKey: string): Promise<void> {
    this.setStatus(providerAttemptId, 'FAILED', 'cancelled');
    return Promise.resolve();
  }

  removeFromCall(providerAttemptId: string, _idempotencyKey: string): Promise<void> {
    this.setStatus(providerAttemptId, 'CALL_ENDED', 'call_ended');
    return Promise.resolve();
  }

  getAttempt(providerAttemptId: string): Promise<CaptureAttemptSnapshot> {
    return Promise.resolve(this.required(providerAttemptId));
  }

  getArtifacts(providerAttemptId: string): Promise<readonly CaptureArtifactSnapshot[]> {
    return Promise.resolve(this.required(providerAttemptId).artifacts);
  }

  deleteMedia(providerAttemptId: string, _idempotencyKey: string): Promise<void> {
    const attempt = this.required(providerAttemptId);
    this.attempts.set(providerAttemptId, {
      ...attempt,
      artifacts: attempt.artifacts.map((artifact) => ({ ...artifact, status: 'DELETED' })),
    });
    return Promise.resolve();
  }

  verifyWebhook(input: ProviderWebhookVerificationInput): VerifiedProviderWebhook {
    const id = this.header(input.headers, 'webhook-id') ?? 'fake-webhook';
    return {
      id,
      timestamp: String(Math.floor((input.now ?? new Date()).getTime() / 1000)),
      payload: JSON.parse(input.rawBody.toString('utf8')) as unknown,
    };
  }

  normalizeWebhook(webhook: VerifiedProviderWebhook): CaptureProviderEvent {
    return webhook.payload as CaptureProviderEvent;
  }

  seedAttempt(attempt: CaptureAttemptSnapshot): void {
    this.attempts.set(attempt.providerAttemptId, attempt);
  }

  private create(input: CreateCaptureInput, joinAt?: string): CaptureAttemptSnapshot {
    this.sequence += 1;
    const providerAttemptId = `fake-bot-${this.sequence}`;
    const attempt: CaptureAttemptSnapshot = {
      provider: 'fake',
      providerAttemptId,
      status: 'CREATED',
      rawCode: 'created',
      occurredAt: new Date(this.sequence * 1000).toISOString(),
      ...(joinAt ? { joinAt } : {}),
      metadata: input.metadata,
      artifacts: [],
    };
    this.attempts.set(providerAttemptId, attempt);
    return attempt;
  }

  private setStatus(
    providerAttemptId: string,
    status: CaptureAttemptSnapshot['status'],
    rawCode: string,
  ): void {
    this.sequence += 1;
    const attempt = this.required(providerAttemptId);
    this.attempts.set(providerAttemptId, {
      ...attempt,
      status,
      rawCode,
      occurredAt: new Date(this.sequence * 1000).toISOString(),
    });
  }

  private required(id: string): CaptureAttemptSnapshot {
    const attempt = this.attempts.get(id);
    if (!attempt) throw new Error(`Unknown fake capture attempt: ${id}`);
    return attempt;
  }

  private header(
    headers: ProviderWebhookVerificationInput['headers'],
    name: string,
  ): string | undefined {
    const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    return typeof value === 'string' ? value : undefined;
  }
}
