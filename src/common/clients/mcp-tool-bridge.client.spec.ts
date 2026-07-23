import type { ConfigService } from '@nestjs/config';
import { McpToolBridgeClient } from './mcp-tool-bridge.client';

describe('McpToolBridgeClient transport', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('mints a user-scoped gmail:read token and calls only the Gmail MCP tool', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService;
    const fetchMock = jest.spyOn(global, 'fetch');
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'gmail-token' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { tools: [{ name: 'gmail.search_messages' }] } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { structuredContent: { messages: [] } } }), {
          status: 200,
        }),
      );

    const client = new McpToolBridgeClient(config);
    const tool = client.buildGmailTools({
      userId: 'user-1',
      organizationId: 'org-1',
    }).gmailSearchMessages;

    await expect(tool.execute?.({ query: 'from:alice@example.com' })).resolves.toEqual({
      structuredContent: { messages: [] },
    });

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      userId: 'user-1',
      organizationId: 'org-1',
      scopes: ['gmail:read'],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({
      method: 'tools/call',
      params: { name: 'gmail.search_messages' },
    });
  });

  it('advertises both MCP response media types for discovery and tool calls', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService;
    const fetchMock = jest.spyOn(global, 'fetch');
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'mcp-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { tools: [{ name: 'posthog.list_projects' }] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { structuredContent: { projects: [] } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new McpToolBridgeClient(config);
    const tool = client.buildPosthogTools({
      userId: 'user-1',
      organizationId: 'org-1',
    }).posthogListProjects;

    await tool.execute?.({});

    for (const call of [fetchMock.mock.calls[1], fetchMock.mock.calls[2]]) {
      expect(call?.[1]?.headers).toMatchObject({
        Accept: 'application/json, text/event-stream',
      });
    }
  });

  it('does not misreport failed MCP discovery as a disconnected integration', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService;
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'mcp-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Not Acceptable' }), {
          status: 406,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new McpToolBridgeClient(config);
    const tool = client.buildPosthogTools({
      userId: 'user-1',
      organizationId: 'org-1',
    }).posthogListProjects;

    await expect(tool.execute?.({})).rejects.toThrow('PostHog MCP tool discovery failed (406)');
  });

  it('reports denied PostHog access without claiming the integration is disconnected', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService;
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'mcp-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { tools: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            connected: true,
            status: 'connected',
            projectId: 'project-1',
            projectName: 'Collabute',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );

    const client = new McpToolBridgeClient(config);
    const tool = client.buildPosthogTools({
      userId: 'member-1',
      organizationId: 'org-1',
    }).posthogListProjects;

    await expect(tool.execute?.({})).resolves.toMatchObject({
      type: 'access_prompt',
      notConnected: false,
      reason: 'permission_denied',
      requiredAction: 'ask_admin',
    });
  });

  it('rechecks PostHog discovery immediately after member access is enabled', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService;
    jest
      .spyOn(global, 'fetch')
      // First member attempt: token, denied discovery, org-level connected status.
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'mcp-token-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { tools: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ connected: true, status: 'connected' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // Second attempt after the admin enables Member access.
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: 'mcp-token-2' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: { tools: [{ name: 'posthog.list_projects' }] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result: { structuredContent: { projects: [{ id: 'project-1' }] } } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );

    const client = new McpToolBridgeClient(config);
    const tool = client.buildPosthogTools({
      userId: 'member-1',
      organizationId: 'org-1',
    }).posthogListProjects;

    await expect(tool.execute?.({})).resolves.toMatchObject({
      type: 'access_prompt',
      reason: 'permission_denied',
    });
    await expect(tool.execute?.({})).resolves.toMatchObject({
      structuredContent: { projects: [{ id: 'project-1' }] },
    });
  });

  it('preserves the configured PostHog project in status responses', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
        if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
        return undefined;
      }),
    } as unknown as ConfigService;
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          connected: true,
          status: 'connected',
          organizationId: 'posthog-org-1',
          organizationName: 'Collabute',
          projectId: 'project-1',
          projectName: 'Landing Page',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const client = new McpToolBridgeClient(config);

    await expect(client.getPosthogStatus('org-1')).resolves.toMatchObject({
      isConnected: true,
      projectId: 'project-1',
      projectName: 'Landing Page',
    });
  });
});
