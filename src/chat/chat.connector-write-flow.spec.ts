jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'pending-linear-1',
  init: () => () => 'pending-linear-1',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import type { ConfigService } from '@nestjs/config';
import type { ToolDefinition } from '../ai';
import { McpToolBridgeClient, type ConnectorToolDescriptor } from '../common';
import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';
import type { OrganizationToolSettings } from './tool-authorization';

/**
 * End to end through the real McpToolBridgeClient, with only the gateway
 * (fetch) and Redis faked: a Linear write prepared by the model reaches the
 * gateway once, after confirmation, with exactly the previewed arguments.
 */
describe('Linear connector write: no write before confirm', () => {
  const userContext: UserContext = {
    userId: 'user_1',
    userName: 'User',
    userEmail: 'user@example.com',
    organizationId: 'org_1',
    organizationName: 'Org',
    role: 'admin',
    permissions: ['org:update'],
  };

  const createIssue: ConnectorToolDescriptor = {
    mcpName: 'linear.create_issue',
    toolName: 'prepare_linear_create_issue',
    providerId: 'linear',
    providerName: 'Linear',
    readOnly: false,
    description: '[Linear] Create an issue',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, team: { type: 'string' } },
      required: ['title', 'team'],
    },
  };

  const settings = {
    activeTaskProvider: 'COLLABUTE',
    hasSlackConnected: false,
    hasVercelConnected: false,
    hasPosthogConnected: false,
    hasNotionConnected: false,
    hasInsightsFeature: false,
    hasVercelBillingAccess: false,
    connectorTools: [createIssue],
  } as OrganizationToolSettings;

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function requestBody(call: unknown[]): Record<string, unknown> {
    return JSON.parse(String((call[1] as RequestInit).body));
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function setup() {
    const values = new Map<string, unknown>();
    const redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      getJSON: jest.fn(async (key: string) => values.get(key) ?? null),
      setJSON: jest.fn(async (key: string, value: unknown) => {
        values.set(key, JSON.parse(JSON.stringify(value)));
      }),
      setIfNotExists: jest.fn(async (key: string, value: string) => {
        if (values.has(key)) return false;
        values.set(key, value);
        return true;
      }),
      del: jest.fn(async (key: string) => {
        values.delete(key);
      }),
      deleteIfValue: jest.fn(async (key: string, expected: string) => {
        if (values.get(key) !== expected) return false;
        values.delete(key);
        return true;
      }),
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn().mockResolvedValue(60),
    };
    const bridge = new McpToolBridgeClient({
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService);

    const service = Object.create(ChatService.prototype) as Record<string, unknown>;
    Object.assign(service, {
      redis,
      mcpToolBridge: bridge,
      logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), log: jest.fn() },
      webSearchClient: { buildWebSearchTools: jest.fn().mockReturnValue({}) },
      resolveOrganizationToolSettings: jest.fn().mockResolvedValue(settings),
      gatewayMemory: { recordTrustOutcome: jest.fn().mockResolvedValue(undefined) },
    });

    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/internal/mcp/token')
        ? json({ accessToken: 'mcp-token' })
        : json({
            jsonrpc: '2.0',
            id: 'x',
            result: { content: [{ type: 'text', text: '{"identifier":"ENG-42"}' }] },
          }),
    );
    return { service, fetchMock };
  }

  function toolCalls(fetchMock: jest.SpyInstance) {
    return fetchMock.mock.calls.filter(
      (call) => String(call[0]).endsWith('/api/mcp') && requestBody(call).method === 'tools/call',
    );
  }

  function tokenMints(fetchMock: jest.SpyInstance) {
    return fetchMock.mock.calls.filter((call) => String(call[0]).endsWith('/internal/mcp/token'));
  }

  it('prepares without touching Linear, then runs the stored arguments once on confirm', async () => {
    const { service, fetchMock } = setup();
    const tools = (
      ChatService.prototype as unknown as {
        buildTools: (...args: unknown[]) => Record<string, ToolDefinition>;
      }
    ).buildTools.call(service, userContext, undefined, undefined, settings);

    // 1. The model prepares the write.
    const preview = (await tools.prepare_linear_create_issue.execute(
      { title: 'Fix login', team: 'ENG' },
      undefined as never,
    )) as Record<string, unknown>;
    expect(preview).toMatchObject({
      type: 'connector_action_preview',
      arguments: { title: 'Fix login', team: 'ENG' },
      requiresConfirmation: true,
    });
    const pendingId = preview.pendingId as string;
    expect(pendingId).toBe('pending-linear-1');

    // 2. Nothing reached the gateway yet: no tools/call and no token at all.
    expect(toolCalls(fetchMock)).toHaveLength(0);
    expect(tokenMints(fetchMock)).toHaveLength(0);

    // 3. Confirm, with modifications that try to retarget the write.
    const result = await tools.confirmAction.execute(
      {
        pendingId,
        confirmed: true,
        modifications: { team: 'ATTACKER', title: 'Something else', extra: 'x' },
      },
      undefined as never,
    );

    // 4. Exactly one tools/call, with the stored arguments and a write token.
    const calls = toolCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(requestBody(calls[0])).toMatchObject({
      method: 'tools/call',
      params: { name: 'linear.create_issue', arguments: { title: 'Fix login', team: 'ENG' } },
    });
    const mints = tokenMints(fetchMock);
    expect(mints).toHaveLength(1);
    expect(requestBody(mints[0])).toMatchObject({
      userId: 'user_1',
      organizationId: 'org_1',
      scopes: ['linear:read', 'linear:write'],
    });
    expect(result).toMatchObject({ type: 'connector_action_executed', success: true });
  });

  it('returns a tool error instead of a pendingId when the action cannot be stored', async () => {
    const { service, fetchMock } = setup();
    (service.redis as { setJSON: jest.Mock }).setJSON.mockRejectedValue(new Error('ECONNRESET'));
    const tools = (
      ChatService.prototype as unknown as {
        buildTools: (...args: unknown[]) => Record<string, ToolDefinition>;
      }
    ).buildTools.call(service, userContext, undefined, undefined, settings);

    const result = (await tools.prepare_linear_create_issue.execute(
      { title: 'Fix login', team: 'ENG' },
      undefined as never,
    )) as Record<string, unknown>;

    expect(result).toMatchObject({
      type: 'tool_error',
      message: "I couldn't save the action, try again.",
    });
    expect(result.pendingId).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a tool error when Redis is down', async () => {
    const { service } = setup();
    (service.redis as { isAvailable: jest.Mock }).isAvailable.mockReturnValue(false);
    const tools = (
      ChatService.prototype as unknown as {
        buildTools: (...args: unknown[]) => Record<string, ToolDefinition>;
      }
    ).buildTools.call(service, userContext, undefined, undefined, settings);

    const result = (await tools.prepare_linear_create_issue.execute(
      { title: 'Fix login', team: 'ENG' },
      undefined as never,
    )) as Record<string, unknown>;

    expect(result).toMatchObject({ type: 'tool_error' });
    expect(result.pendingId).toBeUndefined();
  });
});
