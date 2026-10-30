import type { ConfigService } from '@nestjs/config';
import { InboxClient } from './inbox.client';

const makeConfig = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

const jsonResponse = (body: unknown, ok = true, status = 200) =>
  ({
    ok,
    status,
    headers: { get: () => null },
    json: async () => body,
  }) as unknown as Response;

const notification = {
  id: 'notif_1',
  title: 'Report ready',
  description: null,
  type: 'AGENT_MESSAGE',
  sourceType: 'AGENT',
  sourceId: 'flow',
  actionUrl: null,
  read: false,
  createdAt: '2026-10-30T10:00:00.000Z',
  metadata: null,
};

describe('InboxClient.notifyUserAsFlow', () => {
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;
  let client: InboxClient;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    client = new InboxClient(
      makeConfig({ API_GATEWAY_URL: 'http://gateway', INTERNAL_SERVICE_KEY: 'secret' }),
    );
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('posts an AGENT_MESSAGE with exactly the gateway contract', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ notification }));

    await client.notifyUserAsFlow({
      userId: 'user_1',
      organizationId: 'org_1',
      title: 'Report ready',
      description: 'Churn is up.',
      actionUrl: '/chat/conv_1',
      priority: 'high',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://gateway/api/inbox/internal/create');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual(
      expect.objectContaining({ 'x-internal-key': 'secret', 'Content-Type': 'application/json' }),
    );
    expect(JSON.parse(init.body as string)).toEqual({
      userId: 'user_1',
      organizationId: 'org_1',
      type: 'AGENT_MESSAGE',
      sourceType: 'AGENT',
      sourceId: 'flow',
      title: 'Report ready',
      description: 'Churn is up.',
      actionUrl: '/chat/conv_1',
      metadata: { agent: { id: 'flow', label: 'Flow' }, priority: 'high' },
    });
  });

  it('leaves out the optional fields it was not given', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ notification }));

    await client.notifyUserAsFlow({
      userId: 'user_1',
      organizationId: 'org_1',
      title: 'Report ready',
      priority: 'normal',
    });

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(Object.keys(body).sort()).toEqual(
      ['metadata', 'organizationId', 'sourceId', 'sourceType', 'title', 'type', 'userId'].sort(),
    );
  });

  it.each([
    [{ notification }, { status: 'created', notification }],
    [{ queued: true, deliveryMode: 'BATCHED' }, { status: 'queued' }],
    [
      { skipped: true, reason: 'agent_messages_disabled' },
      { status: 'skipped', reason: 'agent_messages_disabled' },
    ],
  ])('maps %j', async (response, outcome) => {
    fetchMock.mockResolvedValue(jsonResponse(response));

    await expect(
      client.notifyUserAsFlow({
        userId: 'user_1',
        organizationId: 'org_1',
        title: 'Hi',
        priority: 'normal',
      }),
    ).resolves.toEqual(outcome);
  });

  it('reports a 4xx as failed and not sent', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'bad' }, false, 400));

    await expect(
      client.notifyUserAsFlow({ userId: 'u', organizationId: 'o', title: 'Hi', priority: 'normal' }),
    ).resolves.toEqual({ status: 'failed', maybeSent: false });
  });

  it('reports a 5xx as failed and maybe sent', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'boom' }, false, 502));

    await expect(
      client.notifyUserAsFlow({ userId: 'u', organizationId: 'o', title: 'Hi', priority: 'normal' }),
    ).resolves.toEqual({ status: 'failed', maybeSent: true });
  });

  it('reports a timeout as failed and maybe sent', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));

    await expect(
      client.notifyUserAsFlow({ userId: 'u', organizationId: 'o', title: 'Hi', priority: 'normal' }),
    ).resolves.toEqual({ status: 'failed', maybeSent: true });
  });

  it('reports a dropped connection as failed and maybe sent', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(
      client.notifyUserAsFlow({ userId: 'u', organizationId: 'o', title: 'Hi', priority: 'normal' }),
    ).resolves.toEqual({ status: 'failed', maybeSent: true });
  });

  it('reports failed without calling the gateway when it is not configured', async () => {
    const unconfigured = new InboxClient(makeConfig({}));

    await expect(
      unconfigured.notifyUserAsFlow({
        userId: 'u',
        organizationId: 'o',
        title: 'Hi',
        priority: 'normal',
      }),
    ).resolves.toEqual({ status: 'failed', maybeSent: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps createNotification returning only created notifications', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ notification }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ skipped: true, reason: 'muted' }));
    const input = {
      userId: 'u',
      organizationId: 'o',
      type: 'SYNC_COMPLETED' as const,
      title: 'Done',
    };

    await expect(client.createNotification(input)).resolves.toEqual(notification);
    await expect(client.createNotification(input)).resolves.toBeNull();
  });
});
