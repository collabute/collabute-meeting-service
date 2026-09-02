import { GatewayScheduleClient, GatewayScheduleClientError } from './gateway-schedule.client';

function createClient(env: Record<string, string | undefined>) {
  const config = { get: (key: string) => env[key] };
  return new GatewayScheduleClient(config as never);
}

function mockFetch(status: number, body: unknown = {}) {
  const response = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
  global.fetch = jest.fn().mockResolvedValue(response) as unknown as typeof fetch;
}

const configured = {
  API_GATEWAY_URL: 'http://gateway.test',
  INTERNAL_SERVICE_KEY: 'secret',
};

describe('GatewayScheduleClient run lifecycle', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('throws when the client is not configured instead of returning null', async () => {
    const client = createClient({});

    await expect(client.startRun('run_1')).rejects.toBeInstanceOf(GatewayScheduleClientError);
  });

  it('throws on non-2xx responses so Inngest retries the step', async () => {
    mockFetch(401, { message: 'Invalid internal service key' });
    const client = createClient(configured);

    await expect(client.startRun('run_1')).rejects.toMatchObject({
      name: 'GatewayScheduleClientError',
      status: 401,
    });
    await expect(client.completeRun('run_1', { status: 'failed' })).rejects.toBeInstanceOf(
      GatewayScheduleClientError,
    );
  });

  it('returns the run on success', async () => {
    mockFetch(200, { id: 'run_1', status: 'running' });
    const client = createClient(configured);

    await expect(client.startRun('run_1')).resolves.toMatchObject({ status: 'running' });
  });

  it('resolves null from getRun only for a 404', async () => {
    const client = createClient(configured);

    mockFetch(404, { message: 'Schedule run not found' });
    await expect(client.getRun('run_1')).resolves.toBeNull();

    mockFetch(500, { message: 'boom' });
    await expect(client.getRun('run_1')).rejects.toBeInstanceOf(GatewayScheduleClientError);
  });

  it('keeps createSchedule soft-failing for callers that check for null', async () => {
    mockFetch(500, { message: 'boom' });
    const client = createClient(configured);

    await expect(
      client.createSchedule({
        userId: 'u',
        organizationId: 'o',
        kind: 'ONE_SHOT',
        name: 'n',
        prompt: 'p',
        scheduleSpec: { type: 'once', runAt: new Date().toISOString() },
      }),
    ).resolves.toBeNull();
  });
});
