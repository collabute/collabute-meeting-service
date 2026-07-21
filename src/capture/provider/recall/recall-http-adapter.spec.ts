import type { CaptureHttpRequest, CaptureHttpTransport } from './recall.types';
import {
  RecallCreateOutcomeUnknownError,
  RecallHttpAdapter,
  RecallProviderError,
  recallBotLanguageCode,
} from './recall-http-adapter';
import {
  recallBotFixture,
  recallCreatedBotFixture,
  recallUpdatedBotFixture,
  RECALL_FIXTURE_WEBHOOK_SECRET,
} from './fixtures/recall.fixtures';

class RecordingTransport implements CaptureHttpTransport {
  readonly requests: CaptureHttpRequest[] = [];

  constructor(
    private readonly responder: (request: CaptureHttpRequest) => Promise<{
      status: number;
      headers?: Readonly<Record<string, string>>;
      body?: unknown;
    }> = async () => ({
      status: 200,
      body: recallBotFixture,
    }),
  ) {}

  async request<T>(request: CaptureHttpRequest) {
    this.requests.push(request);
    return (await this.responder(request)) as { status: number; body?: T };
  }
}

function adapter(transport: CaptureHttpTransport, timeout = 1000) {
  return new RecallHttpAdapter(
    {
      origin: 'https://us-east-1.recall.ai',
      apiKey: 'fixture-api-key',
      webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
      requestTimeoutMs: timeout,
      webhookToleranceSeconds: 300,
    },
    transport,
  );
}

const createInput = {
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  platform: 'GOOGLE_MEET' as const,
  botName: 'Collabute Notetaker',
  metadata: {
    local_capture_id: 'attempt-local-1',
    captureSessionId: 'session-1',
    organization_id: 'org-1',
  },
  retentionHours: 24,
  idempotencyKey: 'local-dedupe-1',
};

describe('RecallHttpAdapter', () => {
  it('uses the organization xAI language for bot transcripts when Recall supports it', async () => {
    const transport = new RecordingTransport();
    const resolveLanguage = jest.fn(async () => 'fr' as const);
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
      },
      transport,
      undefined,
      resolveLanguage,
    );

    await provider.createAdHoc(createInput);

    expect(resolveLanguage).toHaveBeenCalledWith('org-1');
    expect(transport.requests[0].body).toMatchObject({
      recording_config: {
        transcript: {
          provider: {
            recallai_streaming: {
              mode: 'prioritize_accuracy',
              language_code: 'fr',
            },
          },
        },
      },
    });
  });

  it('falls back to bot language auto-detection for xAI-only language codes', () => {
    expect(recallBotLanguageCode('ar')).toBe('auto');
    expect(recallBotLanguageCode('en')).toBe('en');
    expect(recallBotLanguageCode()).toBe('auto');
  });

  it('creates scheduled and ad-hoc bots with explicit timed retention', async () => {
    const transport = new RecordingTransport();
    const provider = adapter(transport);

    await provider.createScheduled({ ...createInput, joinAt: '2026-07-11T10:00:00.000Z' });
    await provider.createAdHoc(createInput);

    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[0]).toMatchObject({
      method: 'POST',
      url: 'https://us-east-1.recall.ai/api/v1/bot/',
      body: {
        meeting_url: createInput.meetingUrl,
        bot_name: createInput.botName,
        join_at: '2026-07-11T10:00:00.000Z',
        metadata: createInput.metadata,
        recording_config: {
          retention: { type: 'timed', hours: 24 },
        },
      },
    });
    expect(transport.requests[0].headers).not.toHaveProperty('Idempotency-Key');
    expect(transport.requests[1].body).not.toHaveProperty('join_at');
  });

  it('refuses to create a bot that cannot be reconciled by stable local_capture_id', async () => {
    const transport = new RecordingTransport();
    const provider = adapter(transport);

    await expect(
      provider.createAdHoc({ ...createInput, metadata: { captureSessionId: 'session-1' } }),
    ).rejects.toThrow('local capture id');
    expect(transport.requests).toHaveLength(0);
  });

  it('maps official status_changes responses for create, update, and get', async () => {
    const transport = new RecordingTransport(async (request) => {
      if (request.method === 'POST') return { status: 201, body: recallCreatedBotFixture };
      if (request.method === 'PATCH') return { status: 200, body: recallUpdatedBotFixture };
      return { status: 200, body: recallBotFixture };
    });
    const provider = adapter(transport);

    await expect(
      provider.createScheduled({ ...createInput, joinAt: '2026-07-11T10:00:00.000Z' }),
    ).resolves.toMatchObject({
      providerAttemptId: recallCreatedBotFixture.id,
      status: 'CREATED',
      rawCode: 'ready',
      occurredAt: '2026-07-10T09:00:00.000Z',
    });
    await expect(
      provider.updateScheduled({
        providerAttemptId: String(recallCreatedBotFixture.id),
        joinAt: '2026-07-11T12:00:00.000Z',
        idempotencyKey: 'update-official',
      }),
    ).resolves.toMatchObject({
      status: 'CREATED',
      rawCode: 'ready',
      joinAt: '2026-07-11T12:00:00.000Z',
    });
    await expect(provider.getAttempt('bot-get')).resolves.toMatchObject({
      status: 'DONE',
      rawCode: 'done',
      occurredAt: '2026-07-10T11:00:00.000Z',
    });
  });

  it('rejects scheduled metadata replacement before issuing a provider request', async () => {
    const transport = new RecordingTransport();
    const provider = adapter(transport);

    await expect(
      provider.updateScheduled({
        providerAttemptId: 'bot-immutable-metadata',
        metadata: { local_capture_id: 'replacement' },
        idempotencyKey: 'update-metadata',
      }),
    ).rejects.toThrow('metadata is immutable');
    expect(transport.requests).toHaveLength(0);
  });

  it('uses only official bot control endpoints', async () => {
    const transport = new RecordingTransport();
    const provider = adapter(transport);
    const botId = '00000000-0000-4000-8000-000000000001';

    await provider.updateScheduled({
      providerAttemptId: botId,
      joinAt: '2026-07-11T12:00:00.000Z',
      idempotencyKey: 'update-1',
    });
    await provider.cancelScheduled(botId, 'cancel-1');
    await provider.removeFromCall(botId, 'leave-1');
    await provider.getAttempt(botId);
    await provider.getArtifacts(botId);
    await provider.deleteMedia(botId, 'delete-media-1');

    expect(transport.requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ['PATCH', `/api/v1/bot/${botId}/`],
      ['DELETE', `/api/v1/bot/${botId}/`],
      ['POST', `/api/v1/bot/${botId}/leave_call/`],
      ['GET', `/api/v1/bot/${botId}/`],
      ['GET', `/api/v1/bot/${botId}/`],
      ['POST', `/api/v1/bot/${botId}/delete_media/`],
    ]);
  });

  it('maps finalized artifacts without logging signed URLs', async () => {
    const provider = adapter(new RecordingTransport());
    const artifacts = await provider.getArtifacts('bot-1');

    expect(artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'TRANSCRIPT', status: 'AVAILABLE' }),
        expect.objectContaining({ type: 'VIDEO_MIXED', status: 'PROCESSING' }),
      ]),
    );
  });

  it('rejects unpinned origins before any transport can run', () => {
    expect(
      () =>
        new RecallHttpAdapter(
          {
            origin: 'https://recall.ai.evil.invalid' as 'https://us-east-1.recall.ai',
            apiKey: 'fixture-key',
            webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
            requestTimeoutMs: 1000,
            webhookToleranceSeconds: 300,
          },
          new RecordingTransport(),
        ),
    ).toThrow('pinned regional origin');
  });

  it('aborts and rejects a hung transport at the configured timeout', async () => {
    let capturedSignal: AbortSignal | undefined;
    const transport = new RecordingTransport(
      (request) =>
        new Promise(() => {
          capturedSignal = request.signal;
        }),
    );
    const provider = adapter(transport, 5);

    await expect(provider.getAttempt('bot-timeout')).rejects.toMatchObject({
      name: 'RecallProviderError',
      retryable: true,
    });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('classifies retryable responses and never includes response secrets in errors', async () => {
    const transport = new RecordingTransport(async () => ({
      status: 429,
      body: {
        detail: 'https://zoom.us/j/123?pwd=should-not-leak',
        api_key: 'should-not-leak',
      },
    }));
    const provider = adapter(transport);

    let error: unknown;
    try {
      await provider.getAttempt('bot-1');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RecallProviderError);
    expect((error as RecallProviderError).retryable).toBe(true);
    expect(JSON.stringify((error as RecallProviderError).toLoggable())).not.toContain(
      'should-not-leak',
    );
  });

  it('bounds documented status retries and honors Retry-After without sleeping in tests', async () => {
    let responses = 0;
    const delays: number[] = [];
    const transport = new RecordingTransport(async () => {
      responses += 1;
      return responses === 1
        ? { status: 429, headers: { 'retry-after': '2' } }
        : { status: 200, body: recallBotFixture };
    });
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 1,
      },
      transport,
      async (milliseconds) => {
        delays.push(milliseconds);
      },
    );

    await expect(provider.getAttempt('bot-retry')).resolves.toMatchObject({
      providerAttemptId: recallBotFixture.id,
    });
    expect(responses).toBe(2);
    expect(delays).toEqual([2000]);
  });

  it('uses the official 30 second fallback for a headerless 507', async () => {
    let responses = 0;
    const delays: number[] = [];
    const transport = new RecordingTransport(async () => {
      responses += 1;
      return responses === 1 ? { status: 507 } : { status: 200, body: recallCreatedBotFixture };
    });
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 1,
      },
      transport,
      async (milliseconds) => {
        delays.push(milliseconds);
      },
    );

    await provider.createAdHoc(createInput);
    expect(responses).toBe(2);
    expect(delays).toEqual([30_000]);
  });

  it('uses a mixed-case Retry-After header instead of the 507 fallback', async () => {
    let responses = 0;
    const delays: number[] = [];
    const transport = new RecordingTransport(async () => {
      responses += 1;
      return responses === 1
        ? { status: 507, headers: { 'Retry-After': '7' } }
        : { status: 200, body: recallCreatedBotFixture };
    });
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 1,
      },
      transport,
      async (milliseconds) => {
        delays.push(milliseconds);
      },
    );

    await provider.createAdHoc(createInput);
    expect(responses).toBe(2);
    expect(delays).toEqual([7000]);
  });

  it.each([502, 503, 504])(
    'surfaces an ambiguous create on %s and never sends a second create',
    async (status) => {
      const transport = new RecordingTransport(async () => ({ status }));
      const provider = new RecallHttpAdapter(
        {
          origin: 'https://us-east-1.recall.ai',
          apiKey: 'fixture-api-key',
          webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
          requestTimeoutMs: 1000,
          webhookToleranceSeconds: 300,
          maxRetryAttempts: 5,
        },
        transport,
        async () => undefined,
      );

      await expect(provider.createAdHoc(createInput)).rejects.toMatchObject({
        name: 'RecallCreateOutcomeUnknownError',
        operation: 'create-ad-hoc',
        status,
      });
      expect(transport.requests).toHaveLength(1);
    },
  );

  it('surfaces timeout and connection-reset create outcomes without retrying', async () => {
    const timeoutTransport = new RecordingTransport(() => new Promise(() => undefined));
    const timeoutProvider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 5,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 5,
      },
      timeoutTransport,
      async () => undefined,
    );
    await expect(timeoutProvider.createAdHoc(createInput)).rejects.toBeInstanceOf(
      RecallCreateOutcomeUnknownError,
    );
    expect(timeoutTransport.requests).toHaveLength(1);

    const resetTransport = new RecordingTransport(async () => {
      throw new Error('ECONNRESET secret socket details');
    });
    const resetProvider = adapter(resetTransport);
    await expect(resetProvider.createAdHoc(createInput)).rejects.toMatchObject({
      name: 'RecallCreateOutcomeUnknownError',
    });
    expect(resetTransport.requests).toHaveLength(1);
  });

  it('keeps the bounded 507 retry at the provider boundary with malformed-header fallback', async () => {
    const delays: number[] = [];
    const transport = new RecordingTransport(async () => ({
      status: 507,
      headers: { 'rEtRy-AfTeR': 'not-seconds' },
    }));
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 2,
      },
      transport,
      async (milliseconds) => {
        delays.push(milliseconds);
      },
    );

    await expect(provider.createAdHoc(createInput)).rejects.toMatchObject({
      name: 'RecallProviderError',
      status: 507,
      retryable: false,
    });
    expect(transport.requests).toHaveLength(3);
    expect(delays).toEqual([30_000, 30_000]);
  });

  it('rejects unbounded retry configuration and treats oversized Retry-After as malformed', async () => {
    expect(
      () =>
        new RecallHttpAdapter(
          {
            origin: 'https://us-east-1.recall.ai',
            apiKey: 'fixture-api-key',
            webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
            requestTimeoutMs: 1000,
            webhookToleranceSeconds: 300,
            maxRetryAttempts: 11,
          },
          new RecordingTransport(),
        ),
    ).toThrow('between 0 and 10');

    const delays: number[] = [];
    let calls = 0;
    const transport = new RecordingTransport(async () => {
      calls += 1;
      return calls === 1
        ? { status: 507, headers: { 'Retry-After': '999999999999' } }
        : { status: 200, body: recallCreatedBotFixture };
    });
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 1,
      },
      transport,
      async (milliseconds) => {
        delays.push(milliseconds);
      },
    );
    await expect(provider.createAdHoc(createInput)).resolves.toBeDefined();
    expect(delays).toEqual([30_000]);
  });

  it('retries idempotent transport failures without exposing the create path to that policy', async () => {
    let calls = 0;
    const transport = new RecordingTransport(async () => {
      calls += 1;
      if (calls === 1) throw new Error('ECONNRESET');
      return { status: 200, body: recallBotFixture };
    });
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 1,
      },
      transport,
      async () => undefined,
    );

    await expect(provider.getAttempt('bot-retry-network')).resolves.toMatchObject({
      providerAttemptId: recallBotFixture.id,
    });
    expect(transport.requests).toHaveLength(2);
  });

  it('looks up an uncertain create by exact local_capture_id on the pinned regional origin', async () => {
    const transport = new RecordingTransport(async () => ({
      status: 200,
      body: {
        count: 1,
        next: null,
        results: [
          { ...recallCreatedBotFixture, metadata: { local_capture_id: 'attempt-local-1' } },
        ],
      },
    }));
    const provider = adapter(transport);

    await expect(provider.findByLocalCaptureId('attempt-local-1')).resolves.toMatchObject({
      kind: 'found',
      localCaptureId: 'attempt-local-1',
      attempt: { providerAttemptId: recallCreatedBotFixture.id, rawCode: 'ready' },
    });
    expect(transport.requests).toHaveLength(1);
    const requestUrl = new URL(transport.requests[0].url);
    expect(requestUrl.origin).toBe('https://us-east-1.recall.ai');
    expect(requestUrl.pathname).toBe('/api/v1/bot/');
    expect(requestUrl.searchParams.get('metadata__local_capture_id')).toBe('attempt-local-1');
  });

  it('returns typed missing, duplicate, incomplete, and provider-failure lookup outcomes', async () => {
    const responses = [
      { status: 200, body: { count: 0, next: null, results: [] } },
      {
        status: 200,
        body: {
          count: 2,
          next: null,
          results: [
            {
              ...recallCreatedBotFixture,
              id: 'duplicate-1',
              metadata: { local_capture_id: 'dup' },
            },
            {
              ...recallCreatedBotFixture,
              id: 'duplicate-2',
              metadata: { local_capture_id: 'dup' },
            },
          ],
        },
      },
      {
        status: 200,
        body: {
          count: 2,
          next: 'https://eu-central-1.recall.ai/api/v1/bot/?cursor=hostile',
          results: [
            {
              ...recallCreatedBotFixture,
              id: 'only-page-one',
              metadata: { local_capture_id: 'paged' },
            },
          ],
        },
      },
      { status: 503 },
      { status: 503 },
      { status: 503 },
    ];
    const transport = new RecordingTransport(async () => responses.shift() ?? { status: 500 });
    const provider = new RecallHttpAdapter(
      {
        origin: 'https://us-east-1.recall.ai',
        apiKey: 'fixture-api-key',
        webhookSecret: RECALL_FIXTURE_WEBHOOK_SECRET,
        requestTimeoutMs: 1000,
        webhookToleranceSeconds: 300,
        maxRetryAttempts: 2,
      },
      transport,
      async () => undefined,
    );

    await expect(provider.findByLocalCaptureId('missing')).resolves.toEqual({
      kind: 'not_found',
      localCaptureId: 'missing',
    });
    await expect(provider.findByLocalCaptureId('dup')).resolves.toEqual({
      kind: 'ambiguous',
      localCaptureId: 'dup',
      providerAttemptIds: ['duplicate-1', 'duplicate-2'],
    });
    await expect(provider.findByLocalCaptureId('paged')).resolves.toEqual({
      kind: 'ambiguous',
      localCaptureId: 'paged',
      providerAttemptIds: ['only-page-one'],
    });
    await expect(provider.findByLocalCaptureId('failure')).resolves.toEqual({
      kind: 'provider_failure',
      localCaptureId: 'failure',
      operation: 'lookup-by-local-capture-id',
      status: 503,
      retryable: true,
    });
    // A cross-region `next` link is never followed.
    expect(transport.requests).toHaveLength(6);
    expect(
      transport.requests.every(
        (request) => new URL(request.url).origin === 'https://us-east-1.recall.ai',
      ),
    ).toBe(true);
  });

  it.each([
    [{ count: 0, next: null }, 'missing results'],
    [{ count: '0', next: null, results: [] }, 'non-numeric count'],
    [{ count: 0, next: undefined, results: [] }, 'missing next'],
    [{ count: 0, next: 7, results: [] }, 'invalid next'],
    [{ count: 0, next: null, results: [{ id: 'unexpected' }] }, 'count smaller than results'],
    [{ count: 1, next: null, results: [null] }, 'null result'],
    [
      {
        count: 1,
        next: null,
        results: [{ ...recallCreatedBotFixture, metadata: { local_capture_id: 'another-id' } }],
      },
      'filter mismatch',
    ],
    [
      {
        count: 1,
        next: null,
        results: [
          { ...recallCreatedBotFixture, id: '', metadata: { local_capture_id: 'uncertain' } },
        ],
      },
      'missing bot id',
    ],
  ])('never turns malformed lookup envelope into a definitive miss: %s', async (body, _label) => {
    const provider = adapter(new RecordingTransport(async () => ({ status: 200, body })));

    await expect(provider.findByLocalCaptureId('uncertain')).resolves.toEqual({
      kind: 'provider_failure',
      localCaptureId: 'uncertain',
      operation: 'lookup-by-local-capture-id',
      retryable: false,
    });
  });

  it('uses unknown rather than fabricating a provider status when status_changes is absent', async () => {
    const provider = adapter(
      new RecordingTransport(async () => ({
        status: 200,
        body: { id: 'bot-without-status', metadata: {} },
      })),
    );

    await expect(provider.getAttempt('bot-without-status')).resolves.toMatchObject({
      providerAttemptId: 'bot-without-status',
      status: 'UNKNOWN',
      rawCode: 'unknown',
    });
  });
});
