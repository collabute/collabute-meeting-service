import type { ConfigService } from '@nestjs/config';
import { CommunicationServiceClient } from './communication-service.client';

function createConfigService(): ConfigService {
  return {
    get: jest.fn((key: string) => {
      if (key === 'COMMUNICATION_SERVICE_URL') return 'http://communication-service.test';
      if (key === 'INTERNAL_SERVICE_KEY') return 'test-service-key';
      return undefined;
    }),
  } as unknown as ConfigService;
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  } as Response;
}

describe('CommunicationServiceClient DM delivery', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.MockedFunction<typeof fetch>;
  let client: CommunicationServiceClient;

  beforeEach(() => {
    fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>;
    global.fetch = fetchMock;
    client = new CommunicationServiceClient(createConfigService());
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('prefers connected user-enabled iMessage before Slack', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ connected: true, enabled: true }));

    const platform = await client.pickDeliveryPlatform({
      organizationId: 'org-1',
      userId: 'user-1',
    });

    expect(platform).toBe('imessage');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/internal/imessage/status');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({
      'x-organization-id': 'org-1',
      'x-user-id': 'user-1',
    });
  });

  it('falls back to Slack when iMessage is unavailable', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ connected: false, enabled: true }))
      .mockResolvedValueOnce(jsonResponse({ isConnected: true }));

    const platform = await client.pickDeliveryPlatform({
      organizationId: 'org-1',
      userId: 'user-1',
    });

    expect(platform).toBe('slack');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/internal/slack/status');
  });

  it('picks no platform when neither iMessage nor Slack is connected (Teams is not a choice)', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ connected: false, enabled: true }))
      .mockResolvedValueOnce(jsonResponse({ isConnected: false }));

    const platform = await client.pickDeliveryPlatform({
      organizationId: 'org-1',
      userId: 'user-1',
    });

    expect(platform).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([url]) => String(url)).join(' ')).not.toContain('teams');
  });

  it('sends iMessage DMs through the internal iMessage endpoint', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ delivered: true, conversationId: 'imessage-conv-1' }),
    );

    const result = await client.sendDirectMessageToUser(
      { organizationId: 'org-1', userId: 'user-1' },
      { userId: 'user-1', text: 'Meeting prep is ready.' },
      'imessage',
    );

    expect(result).toEqual({ delivered: true, conversationId: 'imessage-conv-1' });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'http://communication-service.test/internal/imessage/dm',
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      userId: 'user-1',
      text: 'Meeting prep is ready.',
      reason: 'manual',
    });
  });

  it('turns every platform off without COMMUNICATION_SERVICE_URL', async () => {
    const unconfigured = new CommunicationServiceClient({
      get: jest.fn(() => undefined),
    } as unknown as ConfigService);
    const ctx = { organizationId: 'org-1', userId: 'user-1' };

    await expect(unconfigured.pickDeliveryPlatform(ctx)).resolves.toBeNull();
    await expect(
      unconfigured.sendDirectMessageToUser(ctx, { userId: 'user-1', text: 'Hi' }, 'imessage'),
    ).resolves.toEqual({ delivered: false, reason: 'not_configured' });
    await expect(unconfigured.sendMessage(ctx, 'C0123456789', 'Hi')).resolves.toMatchObject({
      error: 'Communication service is not configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
