import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { getToolRisk, requiresConfirmation } from '../../chat/tool-risk';
import {
  connectorFlowToolName,
  connectorProviderForToolName,
  isConnectorWriteToolName,
} from './mcp-connector-tools';
import {
  McpToolBridgeClient,
  connectorInputSchema,
  type ConnectorToolDescriptor,
} from './mcp-tool-bridge.client';

const ctx = { userId: 'user-1', organizationId: 'org-1' };

function config(): ConfigService {
  return {
    get: jest.fn((key: string) => {
      if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
      if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
      return undefined;
    }),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const tokenResponse = () => json({ accessToken: 'mcp-token' });

const GATEWAY_TOOLS = [
  { name: 'posthog.list_projects', annotations: { readOnlyHint: true } },
  {
    name: 'linear.list_issues',
    description: '[Linear] List issues',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'linear.create_issue',
    description: '[Linear] Create an issue',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, team: { type: 'string' } },
      required: ['title', 'team'],
    },
    annotations: { readOnlyHint: false },
  },
  // No annotations at all: not marked read-only, so it is a write.
  {
    name: 'linear.create_comment',
    description: '[Linear] Comment on an issue',
  },
  { name: 'github.get_issue', annotations: { readOnlyHint: true } },
  // The gateway's own Linear sync-cache tool, not the user's connector.
  { name: 'linear.search_tasks', annotations: { readOnlyHint: true } },
];

function toolsListResponse(tools: unknown[] = GATEWAY_TOOLS): Response {
  return json({ jsonrpc: '2.0', id: 'x', result: { tools } });
}

function body(call: unknown[] | undefined): Record<string, unknown> {
  return JSON.parse(String((call?.[1] as RequestInit | undefined)?.body));
}

describe('McpToolBridgeClient connector tools', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('listConnectorTools', () => {
    it('lists only connector-prefixed tools, with their own name, description and schema', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse());

      const tools = await new McpToolBridgeClient(config()).listConnectorTools(ctx);

      // Creates first, then other writes, then reads, each by name.
      expect(tools.map((tool) => tool.mcpName)).toEqual([
        'linear.create_comment',
        'linear.create_issue',
        'linear.list_issues',
      ]);
      expect(tools[1]).toEqual({
        mcpName: 'linear.create_issue',
        toolName: 'prepare_linear_create_issue',
        providerId: 'linear',
        providerName: 'Linear',
        readOnly: false,
        description: '[Linear] Create an issue',
        inputSchema: GATEWAY_TOOLS[2].inputSchema,
      });
      // Listing must see write tools too, so the list token carries both
      // scopes, and the memory scopes for the gateway's memory tools.
      expect(body(fetchMock.mock.calls[0])).toMatchObject({
        userId: 'user-1',
        organizationId: 'org-1',
        scopes: ['linear:read', 'linear:write', 'memory:read', 'memory:write'],
      });
      expect(body(fetchMock.mock.calls[1])).toMatchObject({
        method: 'tools/list',
      });
    });

    it('caches the list per user', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse([]));
      const client = new McpToolBridgeClient(config());

      const first = await client.listConnectorTools(ctx);
      const second = await client.listConnectorTools(ctx);
      expect(second).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Another user gets their own list.
      await expect(
        client.listConnectorTools({
          userId: 'user-2',
          organizationId: 'org-1',
        }),
      ).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('lists again once the cache expires', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (url) =>
          String(url).endsWith('/internal/mcp/token') ? tokenResponse() : toolsListResponse(),
        );
      const client = new McpToolBridgeClient(config());

      await client.listConnectorTools(ctx);
      now.mockReturnValue(1_000_000 + 61_000);
      await client.listConnectorTools(ctx);

      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('degrades to no connector tools when the gateway is down', async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(new McpToolBridgeClient(config()).listConnectorTools(ctx)).resolves.toEqual([]);
    });

    it('degrades to no connector tools when tools/list fails', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(json({ error: 'boom' }, 502));

      await expect(new McpToolBridgeClient(config()).listConnectorTools(ctx)).resolves.toEqual([]);
    });

    it('returns nothing, without calling anything, when the gateway is not configured', async () => {
      const fetchMock = jest.spyOn(global, 'fetch');
      const client = new McpToolBridgeClient({
        get: jest.fn(() => undefined),
      } as unknown as ConfigService);

      await expect(client.listConnectorTools(ctx)).resolves.toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('keeps an empty list (not connected yet) only as long as a failure', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (url) =>
          String(url).endsWith('/internal/mcp/token') ? tokenResponse() : toolsListResponse([]),
        );
      const client = new McpToolBridgeClient(config());

      await client.listConnectorTools(ctx);
      now.mockReturnValue(1_000_000 + 10_000);
      await client.listConnectorTools(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      now.mockReturnValue(1_000_000 + 16_000);
      await client.listConnectorTools(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    describe('limits on remote tool metadata', () => {
      async function listWith(tools: unknown[]) {
        jest
          .spyOn(global, 'fetch')
          .mockResolvedValueOnce(tokenResponse())
          .mockResolvedValueOnce(toolsListResponse(tools));
        return new McpToolBridgeClient(config()).listConnectorTools(ctx);
      }

      it('accepts any object when the input schema root is not an object', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

        const tools = await listWith([
          { name: 'linear.list_issues', inputSchema: { type: 'string' } },
          {
            name: 'linear.get_issue',
            inputSchema: { type: 'object', properties: ['id'] },
          },
          { name: 'linear.list_teams', inputSchema: [{ type: 'object' }] },
        ]);

        expect(tools.map((tool) => tool.inputSchema)).toEqual([
          { type: 'object', properties: {} },
          { type: 'object', properties: {} },
          { type: 'object', properties: {} },
        ]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('linear.list_issues'));
        // The model sees an object schema, whatever the remote sent.
        expect(connectorInputSchema({ type: 'string' }).safeParse({ id: 'x' }).success).toBe(true);
        expect(connectorInputSchema({ type: 'string' }).safeParse('x').success).toBe(false);
      });

      it('truncates a long description with an ellipsis', async () => {
        const [tool] = await listWith([
          { name: 'linear.list_issues', description: 'x'.repeat(5_000) },
        ]);

        expect(tool.description).toHaveLength(1_500);
        expect(tool.description.endsWith('…')).toBe(true);
      });

      it('cuts a long description on code points, never inside a surrogate pair', async () => {
        // A UTF-16 cut at 1,499 units would land between the halves of the first emoji.
        const [tool] = await listWith([
          {
            name: 'linear.list_issues',
            description: `${'x'.repeat(1_498)}${'😀'.repeat(50)}`,
          },
        ]);

        expect(Array.from(tool.description)).toHaveLength(1_500);
        expect(tool.description).toBe(`${'x'.repeat(1_498)}😀…`);
        expect(tool.description).not.toMatch(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
        );
      });

      it('keeps a description of exactly 1,500 code points whole', async () => {
        const description = '😀'.repeat(1_500);
        const [tool] = await listWith([{ name: 'linear.list_issues', description }]);

        expect(tool.description).toBe(description);
      });

      it('drops tools past a 128 KB metadata budget per provider, warning once', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        // Each tool is under the 16 KB schema limit, but 20 of them are not under 128 KB.
        const properties = Object.fromEntries(
          Array.from({ length: 150 }, (_, i) => [
            `field_${String(i).padStart(3, '0')}`,
            { type: 'string', description: 'y'.repeat(40) },
          ]),
        );
        const inputSchema = { type: 'object', properties };
        const description = 'List issues';
        const perTool =
          Buffer.byteLength(JSON.stringify(description), 'utf8') +
          Buffer.byteLength(JSON.stringify(inputSchema), 'utf8');
        expect(perTool).toBeLessThan(16 * 1024);

        const tools = await listWith([
          ...Array.from({ length: 20 }, (_, i) => ({
            name: `linear.tool_${String(i).padStart(2, '0')}`,
            description,
            inputSchema,
            annotations: { readOnlyHint: true },
          })),
        ]);

        const kept = Math.floor((128 * 1024) / perTool);
        expect(kept).toBeLessThan(20);
        expect(tools).toHaveLength(kept);
        expect(tools[kept - 1].mcpName).toBe(`linear.tool_${String(kept - 1).padStart(2, '0')}`);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('over 131072 bytes'));
      });

      it('keeps create_issue when the budget is tight, whatever order the remote lists it in', async () => {
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        // About 9 KB each: 14 fit in 128 KB, so most of the 30 reads are dropped.
        const properties = Object.fromEntries(
          Array.from({ length: 150 }, (_, i) => [
            `field_${String(i).padStart(3, '0')}`,
            { type: 'string', description: 'y'.repeat(40) },
          ]),
        );
        const inputSchema = { type: 'object', properties };
        const reads = Array.from({ length: 30 }, (_, i) => ({
          name: `linear.list_${String(i).padStart(2, '0')}`,
          inputSchema,
          annotations: { readOnlyHint: true },
        }));

        const tools = await listWith([
          ...reads,
          { name: 'linear.update_issue', inputSchema },
          {
            name: 'linear.create_issue',
            inputSchema,
            annotations: { readOnlyHint: false },
          },
        ]);

        const names = tools.map((tool) => tool.mcpName);
        expect(names.length).toBeLessThan(32);
        expect(names.slice(0, 3)).toEqual([
          'linear.create_issue',
          'linear.update_issue',
          'linear.list_00',
        ]);
        expect(names).not.toContain('linear.list_29');
      });

      it('lists the same tools in the same order however the remote orders them', async () => {
        const remote = [
          { name: 'linear.list_issues', annotations: { readOnlyHint: true } },
          { name: 'linear.update_issue' },
          { name: 'linear.create_issue' },
          { name: 'linear.get_issue', annotations: { readOnlyHint: true } },
          { name: 'linear.create_comment' },
        ];

        const forward = await listWith(remote);
        jest.restoreAllMocks();
        const reversed = await listWith([...remote].reverse());

        const expected = [
          'linear.create_comment',
          'linear.create_issue',
          'linear.update_issue',
          'linear.get_issue',
          'linear.list_issues',
        ];
        expect(forward.map((tool) => tool.mcpName)).toEqual(expected);
        expect(reversed.map((tool) => tool.mcpName)).toEqual(expected);
      });

      it('drops a tool whose schema is too large, and logs it', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const properties = Object.fromEntries(
          Array.from({ length: 400 }, (_, i) => [
            `field_${i}`,
            { type: 'string', description: 'y'.repeat(40) },
          ]),
        );

        const tools = await listWith([
          {
            name: 'linear.create_issue',
            inputSchema: { type: 'object', properties },
          },
          {
            name: 'linear.list_issues',
            inputSchema: { type: 'object', properties: {} },
          },
        ]);

        expect(tools.map((tool) => tool.mcpName)).toEqual(['linear.list_issues']);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Dropping MCP connector tool linear.create_issue'),
        );
      });

      it('keeps at most 100 tools per provider', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

        const tools = await listWith(
          Array.from({ length: 130 }, (_, i) => ({
            name: `linear.tool_${String(i).padStart(3, '0')}`,
            annotations: { readOnlyHint: true },
          })),
        );

        expect(tools).toHaveLength(100);
        expect(tools[99].mcpName).toBe('linear.tool_099');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('more than 100'));
      });

      it('keeps the first of two tools that map to the same Flow name, and logs both', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const long = `linear.${'a'.repeat(70)}`;

        const tools = await listWith([
          { name: 'linear.list-issues', annotations: { readOnlyHint: true } },
          { name: 'linear.list_issues', annotations: { readOnlyHint: true } },
          { name: `${long}_one`, annotations: { readOnlyHint: true } },
          { name: `${long}_two`, annotations: { readOnlyHint: true } },
        ]);

        // Listed by name, so the first of each pair by name wins.
        expect(tools.map((tool) => tool.mcpName)).toEqual([`${long}_one`, 'linear.list-issues']);
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(
            /linear\.list-issues and linear\.list_issues both map to linear_list_issues/,
          ),
        );
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`${long}_one and ${long}_two both map to`),
        );
      });
    });
  });

  describe('read/write classification', () => {
    it('names read-only tools linear_* and every other tool prepare_linear_*', () => {
      expect(connectorFlowToolName('linear.list_issues', true)).toBe('linear_list_issues');
      expect(connectorFlowToolName('linear.create_issue', false)).toBe(
        'prepare_linear_create_issue',
      );
      expect(connectorProviderForToolName('prepare_linear_create_issue')?.id).toBe('linear');
      expect(connectorProviderForToolName('linear_list_issues')?.id).toBe('linear');
      expect(connectorProviderForToolName('prepareCreateTask')).toBeUndefined();
      expect(isConnectorWriteToolName('prepare_linear_create_issue')).toBe(true);
      expect(isConnectorWriteToolName('linear_list_issues')).toBe(false);
    });

    it('classifies connector reads as read and writes as confirmation-gated mutations', () => {
      expect(getToolRisk('linear_list_issues')).toBe('read');
      expect(requiresConfirmation('linear_list_issues')).toBe(false);
      expect(getToolRisk('prepare_linear_create_issue')).toBe('mutate_external');
      expect(requiresConfirmation('prepare_linear_create_comment')).toBe(true);
    });

    it('classifies memory writes as internal mutations', () => {
      expect(getToolRisk('memory_list')).toBe('read');
      expect(getToolRisk('memory_read')).toBe('read');
      expect(getToolRisk('memory_write')).toBe('mutate_internal');
      expect(getToolRisk('memory_delete')).toBe('mutate_internal');
    });
  });

  describe('memory tools', () => {
    const MEMORY_TOOLS = [
      {
        name: 'memory.list',
        description: 'Index of everything Flow remembers. Read one with memory.read.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'memory.read',
        description: 'Read one memory by its name (from memory.list).',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'memory.write',
        description: 'Save something durable about the user.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        annotations: { readOnlyHint: false },
      },
      {
        name: 'memory.delete',
        description: 'Delete one memory about the user by name.',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      // Workspace memory tools the gateway already had: not Flow's memory tools.
      { name: 'memory.search', annotations: { readOnlyHint: true } },
    ];

    it('lists the memory tools apart from the connector tools, from one tools/list', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse([...GATEWAY_TOOLS, ...MEMORY_TOOLS]));
      const client = new McpToolBridgeClient(config());

      // Chat asks for both at once.
      const [connectorTools, memoryTools] = await Promise.all([
        client.listConnectorTools(ctx),
        client.listMemoryTools(ctx),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(connectorTools.map((tool) => tool.toolName)).toEqual([
        'prepare_linear_create_comment',
        'prepare_linear_create_issue',
        'linear_list_issues',
      ]);
      expect(memoryTools.map((tool) => [tool.toolName, tool.readOnly])).toEqual([
        ['memory_delete', false],
        ['memory_write', false],
        ['memory_list', true],
        ['memory_read', true],
      ]);
      // Gateway names in descriptions point at Flow's tool names.
      expect(memoryTools.find((tool) => tool.toolName === 'memory_list')?.description).toBe(
        'Index of everything Flow remembers. Read one with memory_read.',
      );
    });

    it('lists no memory tools while the gateway does not offer them', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse());

      await expect(new McpToolBridgeClient(config()).listMemoryTools(ctx)).resolves.toEqual([]);
    });

    it('keeps a list with memory tools but no connector tools only briefly', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (url) =>
          String(url).endsWith('/internal/mcp/token')
            ? tokenResponse()
            : toolsListResponse(MEMORY_TOOLS),
        );
      const client = new McpToolBridgeClient(config());

      await client.listMemoryTools(ctx);
      now.mockReturnValue(1_000_000 + 10_000);
      await client.listMemoryTools(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Past the short TTL: a user who just connected Linear sees it.
      now.mockReturnValue(1_000_000 + 16_000);
      await client.listConnectorTools(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('keeps a list with connector tools for the full cache time', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (url) =>
          String(url).endsWith('/internal/mcp/token')
            ? tokenResponse()
            : toolsListResponse([...GATEWAY_TOOLS, ...MEMORY_TOOLS]),
        );
      const client = new McpToolBridgeClient(config());

      await client.listConnectorTools(ctx);
      now.mockReturnValue(1_000_000 + 30_000);
      await client.listConnectorTools(ctx);

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('lists the connector tools without memory scopes when the gateway refuses them', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(json({ error: 'invalid_scope' }, 400))
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse());
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const client = new McpToolBridgeClient(config());

      const connectorTools = await client.listConnectorTools(ctx);

      expect(connectorTools.map((tool) => tool.toolName)).toContain('linear_list_issues');
      await expect(client.listMemoryTools(ctx)).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const firstScopes = body(fetchMock.mock.calls[0]).scopes as string[];
      const retryScopes = body(fetchMock.mock.calls[1]).scopes as string[];
      expect(firstScopes).toEqual(expect.arrayContaining(['memory:read', 'memory:write']));
      expect(retryScopes).not.toContain('memory:read');
      expect(retryScopes).not.toContain('memory:write');
      expect(retryScopes).toEqual(expect.arrayContaining(['linear:read', 'linear:write']));
      // The retry doesn't inherit the first attempt's (partly spent) timeout.
      expect(fetchMock.mock.calls[1][1]?.signal).not.toBe(fetchMock.mock.calls[0][1]?.signal);
      expect(fetchMock.mock.calls[2][1]?.signal).toBe(fetchMock.mock.calls[1][1]?.signal);
    });

    it('retries without memory scopes on a 403 refusal too', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(json({ error: 'forbidden' }, 403))
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse());
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const tools = await new McpToolBridgeClient(config()).listConnectorTools(ctx);

      expect(tools.map((tool) => tool.toolName)).toContain('linear_list_issues');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['a gateway error', () => Promise.resolve(json({ error: 'boom' }, 500))],
      ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
      [
        'a timeout',
        () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
      ],
    ])('does not retry the listing after %s', async (_label, failure) => {
      const fetchMock = jest.spyOn(global, 'fetch').mockImplementationOnce(failure);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const client = new McpToolBridgeClient(config());

      await expect(client.listConnectorTools(ctx)).resolves.toEqual([]);
      await expect(client.listMemoryTools(ctx)).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    function memoryDescriptor(mcpName: string, readOnly: boolean): ConnectorToolDescriptor {
      return {
        mcpName,
        toolName: mcpName.replace('.', '_'),
        providerId: 'memory',
        providerName: 'Flow memory',
        readOnly,
        description: mcpName,
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      };
    }

    it.each([
      ['memory.read', true, ['memory:read']],
      ['memory.list', true, ['memory:read']],
      ['memory.write', false, ['memory:read', 'memory:write']],
      ['memory.delete', false, ['memory:read', 'memory:write']],
    ])('runs %s right away with only the scopes it needs', async (mcpName, readOnly, scopes) => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          json({ jsonrpc: '2.0', id: 'x', result: { content: [{ type: 'text', text: 'ok' }] } }),
        );
      const tools = new McpToolBridgeClient(config()).buildMemoryTools(ctx, [
        memoryDescriptor(mcpName, readOnly),
      ]);

      const result = await tools[mcpName.replace('.', '_')].execute({ name: 'prefers-mornings' });

      expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
      expect(body(fetchMock.mock.calls[0])).toMatchObject({ scopes });
      expect(body(fetchMock.mock.calls[1])).toMatchObject({
        method: 'tools/call',
        params: { name: mcpName, arguments: { name: 'prefers-mornings' } },
      });
    });

    it('returns a tool error when the gateway call fails', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockRejectedValueOnce(new Error('socket hang up'));

      const result = await new McpToolBridgeClient(config()).callMemoryTool(ctx, 'memory.write', {
        title: 'x',
      });

      expect(result).toMatchObject({ toolName: 'memory.write' });
    });

    it('refuses a name that is not one of the memory tools', async () => {
      await expect(
        new McpToolBridgeClient(config()).callMemoryTool(ctx, 'memory.search', {}),
      ).rejects.toThrow('memory.search is not a memory tool');
    });
  });

  describe('buildConnectorTools', () => {
    const readTool: ConnectorToolDescriptor = {
      mcpName: 'linear.list_issues',
      toolName: 'linear_list_issues',
      providerId: 'linear',
      providerName: 'Linear',
      readOnly: true,
      description: '[Linear] List issues',
      inputSchema: GATEWAY_TOOLS[1].inputSchema as Record<string, unknown>,
    };
    const writeTool: ConnectorToolDescriptor = {
      mcpName: 'linear.create_issue',
      toolName: 'prepare_linear_create_issue',
      providerId: 'linear',
      providerName: 'Linear',
      readOnly: false,
      description: '[Linear] Create an issue',
      inputSchema: GATEWAY_TOOLS[2].inputSchema as Record<string, unknown>,
    };

    it('converts the remote JSON schema to a zod input schema', () => {
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [writeTool],
        jest.fn(),
      );
      const schema = tools.prepare_linear_create_issue.inputSchema;

      expect(schema.safeParse({ title: 'Fix login', team: 'ENG' }).success).toBe(true);
      expect(schema.safeParse({ title: 'Fix login' }).success).toBe(false);
      expect(tools.prepare_linear_create_issue.description).toContain(
        'nothing runs until the user confirms',
      );
    });

    it('only prepares a write: no gateway call happens before confirmation', async () => {
      const fetchMock = jest.spyOn(global, 'fetch');
      const prepareWrite = jest.fn().mockResolvedValue({
        type: 'connector_action_preview',
        pendingId: 'pending-1',
        requiresConfirmation: true,
      });
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [writeTool],
        prepareWrite,
      );

      await expect(
        tools.prepare_linear_create_issue.execute({
          title: 'Fix login',
          team: 'ENG',
        }),
      ).resolves.toMatchObject({
        pendingId: 'pending-1',
        requiresConfirmation: true,
      });
      expect(prepareWrite).toHaveBeenCalledWith(
        writeTool,
        { title: 'Fix login', team: 'ENG' },
        { meetingActionId: undefined },
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('takes a meeting action item id on create-issue and keeps it out of the remote arguments', async () => {
      const prepareWrite = jest.fn().mockResolvedValue({ pendingId: 'pending-1' });
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [writeTool],
        prepareWrite,
      );
      const tool = tools.prepare_linear_create_issue;

      expect(
        tool.inputSchema.safeParse({
          title: 'Fix login',
          team: 'ENG',
          meetingActionId: 'act_1',
        }).success,
      ).toBe(true);
      await tool.execute({
        title: 'Fix login',
        team: 'ENG',
        meetingActionId: 'act_1',
      });

      expect(prepareWrite).toHaveBeenCalledWith(
        writeTool,
        { title: 'Fix login', team: 'ENG' },
        { meetingActionId: 'act_1' },
      );
    });

    it('ignores a meeting action item id that does not look like one', async () => {
      const prepareWrite = jest.fn().mockResolvedValue({ pendingId: 'pending-1' });
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [writeTool],
        prepareWrite,
      );

      await tools.prepare_linear_create_issue.execute({
        title: 'Fix login',
        team: 'ENG',
        meetingActionId: 'act 1; drop',
      });

      expect(prepareWrite).toHaveBeenCalledWith(
        writeTool,
        { title: 'Fix login', team: 'ENG' },
        { meetingActionId: undefined },
      );
    });

    it('passes meetingActionId through untouched when the remote tool has its own', async () => {
      const prepareWrite = jest.fn().mockResolvedValue({ pendingId: 'pending-1' });
      const ownField: ConnectorToolDescriptor = {
        ...writeTool,
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            meetingActionId: { type: 'string' },
          },
        },
      };
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [ownField],
        prepareWrite,
      );

      await tools.prepare_linear_create_issue.execute({
        title: 'x',
        meetingActionId: 'm1',
      });

      expect(prepareWrite).toHaveBeenCalledWith(
        ownField,
        { title: 'x', meetingActionId: 'm1' },
        {},
      );
    });

    it('does not add meetingActionId to other writes', async () => {
      const prepareWrite = jest.fn().mockResolvedValue({ pendingId: 'pending-1' });
      const comment: ConnectorToolDescriptor = {
        ...writeTool,
        mcpName: 'linear.create_comment',
        toolName: 'prepare_linear_create_comment',
        inputSchema: {
          type: 'object',
          properties: { body: { type: 'string' } },
        },
      };
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [comment],
        prepareWrite,
      );

      await tools.prepare_linear_create_comment.execute({ body: 'hi' });

      expect(prepareWrite).toHaveBeenCalledWith(comment, { body: 'hi' }, {});
    });

    it('runs a read straight away with a read-only token', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(json({ result: { content: [{ type: 'text', text: '[]' }] } }));
      const prepareWrite = jest.fn();
      const tools = new McpToolBridgeClient(config()).buildConnectorTools(
        ctx,
        [readTool],
        prepareWrite,
      );

      await expect(tools.linear_list_issues.execute({ query: 'login' })).resolves.toEqual({
        content: [{ type: 'text', text: '[]' }],
      });
      expect(prepareWrite).not.toHaveBeenCalled();
      expect(body(fetchMock.mock.calls[0])).toMatchObject({
        scopes: ['linear:read'],
      });
      expect(body(fetchMock.mock.calls[1])).toMatchObject({
        method: 'tools/call',
        params: { name: 'linear.list_issues', arguments: { query: 'login' } },
      });
    });
  });

  describe('callConnectorTool', () => {
    it('adds the write scope only for a confirmed write', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          json({
            result: {
              content: [{ type: 'text', text: '{"identifier":"ENG-1"}' }],
            },
          }),
        );

      await new McpToolBridgeClient(config()).callConnectorTool(
        ctx,
        'linear.create_issue',
        { title: 'Fix login', team: 'ENG' },
        { write: true },
      );

      expect(body(fetchMock.mock.calls[0])).toMatchObject({
        scopes: ['linear:read', 'linear:write'],
      });
      expect(body(fetchMock.mock.calls[1])).toMatchObject({
        params: {
          name: 'linear.create_issue',
          arguments: { title: 'Fix login', team: 'ENG' },
        },
      });
    });

    it('tells the user to connect Linear in Settings › Connectors when it is not connected', async () => {
      // The gateway's structured "not connected" tool result.
      const data = {
        code: 'MCP_NOT_CONNECTED',
        message: 'Linear is not connected.',
        type: 'connect_prompt',
        notConnected: true,
        integrationType: 'mcp_linear',
        integrationName: 'Linear',
        reason: 'not_connected',
        requiredAction: 'connect',
        scope: 'linear:read',
      };
      const fetchMock = jest
        .spyOn(global, 'fetch')
        // A cached list from before the user disconnected.
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse())
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          json({
            result: {
              content: [{ type: 'text', text: JSON.stringify(data) }],
              data,
              isError: true,
            },
          }),
        )
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(toolsListResponse([]));
      const client = new McpToolBridgeClient(config());
      await client.listConnectorTools(ctx);

      const result = await client.callConnectorTool(
        ctx,
        'linear.list_issues',
        {},
        { write: false },
      );

      expect(result).toMatchObject({
        type: 'connect_prompt',
        notConnected: true,
        integrationType: 'mcp_linear',
        integrationName: 'Linear',
        requiredAction: 'connect',
        settingsLocation: 'Settings › Connectors',
        message: "Linear isn't connected. Connect it in Settings › Connectors and I'll continue.",
      });
      // The stale list is dropped, so the next turn lists the current tools.
      await expect(client.listConnectorTools(ctx)).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    it('asks for a reconnect in Settings › Connectors when the connection needs it', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          json({
            result: {
              data: {
                code: 'MCP_RECONNECT_REQUIRED',
                type: 'connect_prompt',
                reason: 'reconnect_required',
                requiredAction: 'reconnect',
                integrationName: 'Linear',
              },
              isError: true,
            },
          }),
        );

      await expect(
        new McpToolBridgeClient(config()).callConnectorTool(
          ctx,
          'linear.list_issues',
          {},
          { write: false },
        ),
      ).resolves.toMatchObject({
        type: 'connect_prompt',
        requiredAction: 'reconnect',
        message:
          "Linear needs to be reconnected. Reconnect it in Settings › Connectors and I'll continue.",
      });
    });

    it('returns a tool error instead of throwing when the gateway is down', async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(
        new McpToolBridgeClient(config()).callConnectorTool(
          ctx,
          'linear.create_issue',
          { title: 'x' },
          { write: true },
        ),
      ).resolves.toMatchObject({
        type: 'tool_error',
        integrationName: 'Linear',
      });
    });

    it('refuses names that are not connector tools', async () => {
      await expect(
        new McpToolBridgeClient(config()).callConnectorTool(
          ctx,
          'posthog.list_projects',
          {},
          { write: false },
        ),
      ).rejects.toThrow('posthog.list_projects is not a connector tool');
    });
  });
});
