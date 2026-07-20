import type { ConfigService } from '@nestjs/config';
import { McpToolBridgeClient } from './mcp-tool-bridge.client';

describe('McpToolBridgeClient transport', () => {
  afterEach(() => {
    jest.restoreAllMocks();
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
});
