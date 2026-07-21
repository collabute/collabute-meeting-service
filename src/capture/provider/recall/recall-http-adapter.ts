import { isRecallRegionalOrigin } from '../../contracts/capture.config';
import type {
  CaptureArtifactSnapshot,
  CaptureAttemptSnapshot,
} from '../../contracts/capture.types';
import { safeProviderErrorMessage } from '../../contracts/redaction';
import { assertSupportedMeetingUrl } from '../../contracts/meeting-url';
import type {
  CreateCaptureInput,
  CreateScheduledCaptureInput,
  CaptureAttemptLookupOutcome,
  MeetingCaptureAttemptLookup,
  MeetingCaptureProvider,
  ProviderWebhookVerificationInput,
  UpdateScheduledCaptureInput,
  VerifiedProviderWebhook,
} from '../meeting-capture-provider';
import { mapRecallAttempt } from './recall-mappers';
import type {
  CaptureHttpRequest,
  CaptureHttpResponse,
  CaptureHttpTransport,
  RecallAdapterConfig,
  RecallBotListResponse,
  RecallBotResponse,
} from './recall.types';
import { normalizeRecallWebhook, verifyRecallWebhook } from './recall-webhook';
import type { XaiTranscriptionLanguage } from '../../../config/xai-transcription.config';

const MAX_RETRY_ATTEMPTS = 10;
const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;
const RECALL_ACCURACY_LANGUAGE_CODES = new Set<XaiTranscriptionLanguage>([
  'cs',
  'da',
  'de',
  'en',
  'es',
  'fr',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'ms',
  'nl',
  'pl',
  'pt',
  'ro',
  'ru',
  'sv',
  'th',
  'tr',
  'vi',
]);

export function recallBotLanguageCode(language?: XaiTranscriptionLanguage): string {
  return language && RECALL_ACCURACY_LANGUAGE_CODES.has(language) ? language : 'auto';
}

export class RecallProviderError extends Error {
  constructor(
    message: string,
    readonly operation: string,
    readonly status?: number,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'RecallProviderError';
  }

  toLoggable(): Readonly<Record<string, unknown>> {
    return {
      name: this.name,
      operation: this.operation,
      status: this.status,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      message: this.message,
    };
  }
}

/** A create may have succeeded remotely even though no response reached us. */
export class RecallCreateOutcomeUnknownError extends RecallProviderError {
  constructor(operation: string, status?: number) {
    super(
      `Meeting capture provider create outcome is unknown (${operation})`,
      operation,
      status,
      true,
    );
    this.name = 'RecallCreateOutcomeUnknownError';
  }
}

function assertConfig(config: RecallAdapterConfig): void {
  if (!isRecallRegionalOrigin(config.origin)) {
    throw new Error('Recall origin must be a supported pinned regional origin');
  }
  if (!config.apiKey.trim()) throw new Error('Recall API key is required');
  if (!config.webhookSecret.startsWith('whsec_')) {
    throw new Error('Recall webhook secret must use the whsec_ format');
  }
  if (!Number.isSafeInteger(config.requestTimeoutMs) || config.requestTimeoutMs <= 0) {
    throw new Error('Recall request timeout must be a positive integer');
  }
  if (
    config.maxRetryAttempts !== undefined &&
    (!Number.isSafeInteger(config.maxRetryAttempts) ||
      config.maxRetryAttempts < 0 ||
      config.maxRetryAttempts > MAX_RETRY_ATTEMPTS)
  ) {
    throw new Error(`Recall retry attempts must be between 0 and ${MAX_RETRY_ATTEMPTS}`);
  }
}

function botPath(id?: string, action?: string): string {
  const encodedId = id ? encodeURIComponent(id) : '';
  if (!id) return '/api/v1/bot/';
  return `/api/v1/bot/${encodedId}/${action ? `${action}/` : ''}`;
}

function botLookupPath(localCaptureId: string): string {
  const query = new URLSearchParams({ metadata__local_capture_id: localCaptureId });
  return `/api/v1/bot/?${query.toString()}`;
}

function responseHeader(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const match = Object.entries(headers).find(
    ([headerName]) => headerName.toLowerCase() === name.toLowerCase(),
  );
  return match?.[1];
}

function retryAfterMilliseconds(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) return undefined;
  const seconds = Number(normalized);
  if (!Number.isSafeInteger(seconds)) return undefined;
  const milliseconds = seconds * 1000;
  return Number.isSafeInteger(milliseconds) && milliseconds <= MAX_RETRY_AFTER_MS
    ? milliseconds
    : undefined;
}

function requireLocalCaptureId(value: string): string {
  const normalized = value.trim();
  if (!normalized || normalized !== value || normalized.length > 255) {
    throw new Error('Recall local capture id must be a non-empty canonical string');
  }
  return normalized;
}

function pinnedRequestUrl(origin: string, path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('Recall request path must be regional-origin relative');
  }
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password) {
    throw new Error('Recall request escaped the pinned regional origin');
  }
  return url.toString();
}

export class RecallHttpAdapter implements MeetingCaptureProvider, MeetingCaptureAttemptLookup {
  readonly name = 'recall' as const;

  constructor(
    private readonly config: RecallAdapterConfig,
    private readonly transport: CaptureHttpTransport,
    private readonly sleep: (milliseconds: number) => Promise<void> = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    private readonly resolveTranscriptionLanguage: (
      organizationId: string,
    ) => Promise<XaiTranscriptionLanguage | undefined> = async () => undefined,
  ) {
    assertConfig(config);
  }

  createScheduled(input: CreateScheduledCaptureInput): Promise<CaptureAttemptSnapshot> {
    return this.createBot(input, input.joinAt);
  }

  createAdHoc(input: CreateCaptureInput): Promise<CaptureAttemptSnapshot> {
    return this.createBot(input);
  }

  async updateScheduled(input: UpdateScheduledCaptureInput): Promise<CaptureAttemptSnapshot> {
    if (input.metadata !== undefined) {
      throw new Error('Recall reconciliation metadata is immutable after bot creation');
    }
    const body: Record<string, unknown> = {};
    if (input.meetingUrl !== undefined) body.meeting_url = input.meetingUrl;
    if (input.meetingUrl !== undefined) assertSupportedMeetingUrl(input.meetingUrl);
    if (input.botName !== undefined) body.bot_name = input.botName;
    if (input.joinAt !== undefined) body.join_at = input.joinAt;
    if (input.retentionHours !== undefined) {
      body.recording_config = this.recordingConfig(input.retentionHours, false);
    }

    const response = await this.request<RecallBotResponse>(
      'update-scheduled',
      'PATCH',
      botPath(input.providerAttemptId),
      body,
      input.idempotencyKey,
    );
    return mapRecallAttempt(response.body ?? {});
  }

  async cancelScheduled(providerAttemptId: string, idempotencyKey: string): Promise<void> {
    await this.request(
      'cancel-scheduled',
      'DELETE',
      botPath(providerAttemptId),
      undefined,
      idempotencyKey,
    );
  }

  async removeFromCall(providerAttemptId: string, idempotencyKey: string): Promise<void> {
    await this.request(
      'remove-from-call',
      'POST',
      botPath(providerAttemptId, 'leave_call'),
      undefined,
      idempotencyKey,
    );
  }

  async getAttempt(providerAttemptId: string): Promise<CaptureAttemptSnapshot> {
    const response = await this.request<RecallBotResponse>(
      'get-attempt',
      'GET',
      botPath(providerAttemptId),
    );
    return mapRecallAttempt(response.body ?? {});
  }

  async getArtifacts(providerAttemptId: string): Promise<readonly CaptureArtifactSnapshot[]> {
    return (await this.getAttempt(providerAttemptId)).artifacts;
  }

  async findByLocalCaptureId(localCaptureIdValue: string): Promise<CaptureAttemptLookupOutcome> {
    const localCaptureId = requireLocalCaptureId(localCaptureIdValue);
    let response: CaptureHttpResponse<RecallBotListResponse>;
    try {
      response = await this.request<RecallBotListResponse>(
        'lookup-by-local-capture-id',
        'GET',
        botLookupPath(localCaptureId),
      );
    } catch (error) {
      if (error instanceof RecallProviderError) {
        return {
          kind: 'provider_failure',
          localCaptureId,
          operation: error.operation,
          ...(error.status === undefined ? {} : { status: error.status }),
          retryable: error.retryable,
        };
      }
      throw error;
    }

    const body = response.body ?? {};
    if (
      typeof body.count !== 'number' ||
      !Number.isSafeInteger(body.count) ||
      body.count < 0 ||
      (body.next !== null && (typeof body.next !== 'string' || body.next.length === 0)) ||
      !Array.isArray(body.results)
    ) {
      return {
        kind: 'provider_failure',
        localCaptureId,
        operation: 'lookup-by-local-capture-id',
        retryable: false,
      };
    }
    const results = body.results;
    if (
      body.count < results.length ||
      results.some((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
        const bot = value as RecallBotResponse;
        const metadata = bot.metadata;
        return (
          typeof bot.id !== 'string' ||
          bot.id.length === 0 ||
          !metadata ||
          typeof metadata !== 'object' ||
          Array.isArray(metadata) ||
          (metadata as Record<string, unknown>).local_capture_id !== localCaptureId
        );
      })
    ) {
      return {
        kind: 'provider_failure',
        localCaptureId,
        operation: 'lookup-by-local-capture-id',
        retryable: false,
      };
    }
    let mapped: CaptureAttemptSnapshot[];
    try {
      mapped = results.map((bot) => mapRecallAttempt(bot as RecallBotResponse));
    } catch {
      return {
        kind: 'provider_failure',
        localCaptureId,
        operation: 'lookup-by-local-capture-id',
        retryable: false,
      };
    }
    const incomplete = body.next !== null || body.count > results.length;

    if (body.count === 0 && mapped.length === 0 && !incomplete) {
      return { kind: 'not_found', localCaptureId };
    }
    if (mapped.length === 1 && !incomplete) {
      return { kind: 'found', localCaptureId, attempt: mapped[0] };
    }
    return {
      kind: 'ambiguous',
      localCaptureId,
      providerAttemptIds: mapped.map((attempt) => attempt.providerAttemptId),
    };
  }

  async deleteMedia(providerAttemptId: string, idempotencyKey: string): Promise<void> {
    await this.request(
      'delete-media',
      'POST',
      botPath(providerAttemptId, 'delete_media'),
      undefined,
      idempotencyKey,
    );
  }

  verifyWebhook(input: ProviderWebhookVerificationInput): VerifiedProviderWebhook {
    return verifyRecallWebhook(input, {
      secret: this.config.webhookSecret,
      toleranceSeconds: this.config.webhookToleranceSeconds,
    });
  }

  normalizeWebhook(webhook: VerifiedProviderWebhook) {
    return normalizeRecallWebhook(webhook);
  }

  private async createBot(
    input: CreateCaptureInput,
    joinAt?: string,
  ): Promise<CaptureAttemptSnapshot> {
    assertSupportedMeetingUrl(input.meetingUrl, input.platform);
    requireLocalCaptureId(input.metadata.local_capture_id ?? '');
    const organizationId = input.metadata.organization_id?.trim();
    const language = organizationId
      ? await this.resolveTranscriptionLanguage(organizationId)
      : undefined;
    const response = await this.request<RecallBotResponse>(
      joinAt ? 'create-scheduled' : 'create-ad-hoc',
      'POST',
      botPath(),
      {
        meeting_url: input.meetingUrl,
        bot_name: input.botName,
        ...(joinAt ? { join_at: joinAt } : {}),
        metadata: input.metadata,
        recording_config: this.recordingConfig(
          input.retentionHours,
          input.captureVideo ?? false,
          language,
        ),
      },
      // Recall's Create Bot contract does not provide durable deduplication.
      // The caller must use input.idempotencyKey in Collabute's session store.
      undefined,
      'create',
    );
    return mapRecallAttempt(response.body ?? {});
  }

  private recordingConfig(
    retentionHours: number,
    captureVideo: boolean,
    language?: XaiTranscriptionLanguage,
  ): Record<string, unknown> {
    if (!Number.isSafeInteger(retentionHours) || retentionHours <= 0) {
      throw new Error('Recall retention hours must be a positive integer');
    }

    return {
      transcript: {
        provider: {
          recallai_streaming: {
            mode: 'prioritize_accuracy',
            language_code: recallBotLanguageCode(language),
          },
        },
        diarization: { use_separate_streams_when_available: true },
      },
      retention: { type: 'timed', hours: retentionHours },
      ...(captureVideo ? { video_mixed_mp4: {} } : {}),
    };
  }

  private async request<T = unknown>(
    operation: string,
    method: CaptureHttpRequest['method'],
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    safety: 'idempotent' | 'create' = 'idempotent',
  ): Promise<CaptureHttpResponse<T>> {
    const maxRetries = this.config.maxRetryAttempts ?? 0;
    for (let attempt = 0; ; attempt += 1) {
      let response: CaptureHttpResponse<T>;
      try {
        response = await this.requestOnce<T>(operation, method, path, body, idempotencyKey, safety);
      } catch (error) {
        if (
          safety === 'idempotent' &&
          error instanceof RecallProviderError &&
          error.retryable &&
          attempt < maxRetries
        ) {
          await this.sleep((this.config.retryBaseDelayMs ?? 500) * 2 ** attempt);
          continue;
        }
        throw error;
      }
      if (response.status >= 200 && response.status < 300) return response;

      if (safety === 'create' && [502, 503, 504].includes(response.status)) {
        throw new RecallCreateOutcomeUnknownError(operation, response.status);
      }

      const capacityRetry = safety === 'create' && response.status === 507;
      const retryable =
        capacityRetry ||
        (safety === 'idempotent' && [409, 429, 502, 503, 504, 507].includes(response.status));
      const retryAfterMs = retryAfterMilliseconds(responseHeader(response.headers, 'retry-after'));
      if (!retryable || attempt >= maxRetries) {
        throw new RecallProviderError(
          safeProviderErrorMessage(response.status, operation),
          operation,
          response.status,
          // A provider-owned 507 retry series is terminal when exhausted.
          // The scheduler must not start a second capacity-retry series.
          retryable && !capacityRetry,
          retryAfterMs,
        );
      }

      const fallbackDelay = (this.config.retryBaseDelayMs ?? 500) * 2 ** attempt;
      await this.sleep(
        retryAfterMs !== undefined
          ? retryAfterMs
          : capacityRetry
            ? (this.config.adHocCapacityRetryDelayMs ?? 30_000)
            : fallbackDelay,
      );
    }
  }

  private async requestOnce<T = unknown>(
    operation: string,
    method: CaptureHttpRequest['method'],
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    safety: 'idempotent' | 'create' = 'idempotent',
  ): Promise<CaptureHttpResponse<T>> {
    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(
          safety === 'create'
            ? new RecallCreateOutcomeUnknownError(operation)
            : new RecallProviderError(
                `Meeting capture provider timed out (${operation})`,
                operation,
                undefined,
                true,
              ),
        );
      }, this.config.requestTimeoutMs);
    });

    const headers: Record<string, string> = {
      Authorization: `Token ${this.config.apiKey}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    try {
      const response = await Promise.race([
        this.transport.request<T>({
          method,
          url: pinnedRequestUrl(this.config.origin, path),
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: controller.signal,
        }),
        timeout,
      ]);

      return response;
    } catch (error) {
      if (error instanceof RecallProviderError) throw error;
      if (safety === 'create') throw new RecallCreateOutcomeUnknownError(operation);
      throw new RecallProviderError(
        `Meeting capture provider network failure (${operation})`,
        operation,
        undefined,
        true,
      );
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }
}
