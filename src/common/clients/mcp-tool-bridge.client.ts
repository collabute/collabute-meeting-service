import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { ToolDefinition } from '../../ai';
import { buildToolErrorEnvelope } from './tool-error-envelope';
import {
  CONNECTORS_SETTINGS_LOCATION,
  MCP_CONNECTOR_PROVIDERS,
  MEETING_ACTION_ID_ARG,
  connectorFlowToolName,
  connectorProviderForMcpName,
  isConnectorCreateIssueTool,
  parseMeetingActionId,
  type McpConnectorProvider,
} from './mcp-connector-tools';
import {
  MEMORY_READ_SCOPE,
  MEMORY_WRITE_SCOPE,
  flowMemoryToolForMcpName,
  withFlowMemoryToolNames,
} from './mcp-memory-tools';

export interface McpBridgeContext {
  userId: string;
  organizationId: string;
  posthogProjectId?: string;
}

export interface PosthogBridgeProject {
  id: string;
  name: string;
  organizationId?: string | null;
  organizationName?: string | null;
}

export interface PosthogBridgeStatus {
  isConnected: boolean;
  status?: string;
  organizationId?: string | null;
  organizationName?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  error?: string;
}

type McpToolName =
  | 'posthog.list_projects'
  | 'posthog.project_status'
  | 'posthog.list_dashboards'
  | 'posthog.get_dashboard'
  | 'posthog.list_insights'
  | 'posthog.get_insight'
  | 'posthog.ask_analytics'
  | 'posthog.validate_query'
  | 'posthog.run_query'
  | 'posthog.list_errors'
  | 'posthog.get_error'
  | 'posthog.web_analytics_digest'
  | 'posthog.llm_cost_summary'
  | 'posthog.search_docs'
  | 'github.list_repositories'
  | 'github.search_issues'
  | 'github.get_issue'
  | 'github.search_pull_requests'
  | 'github.get_pull_request'
  | 'github.get_file'
  | 'github.list_workflow_runs'
  | 'github.propose_action'
  | 'notion.search'
  | 'notion.get_page'
  | 'notion.get_data_source'
  | 'notion.query_data_source'
  | 'notion.create_page'
  | 'notion.append_to_page'
  | 'notion.update_page_properties'
  | 'gmail.get_profile'
  | 'gmail.list_labels'
  | 'gmail.search_messages'
  | 'gmail.get_message'
  | 'gmail.get_thread'
  | 'gmail.get_attachment';

export type NotionWriteToolName =
  | 'notion.create_page'
  | 'notion.append_to_page'
  | 'notion.update_page_properties';

type McpBridgeProvider = 'posthog' | 'notion' | 'gmail' | 'github';

interface McpProviderConfig {
  prefix: string;
  integrationType: string;
  integrationName: string;
  scope: string;
  mintScopes: string[];
}

const PROVIDER_CONFIGS: Record<McpBridgeProvider, McpProviderConfig> = {
  posthog: {
    prefix: 'posthog.',
    integrationType: 'posthog',
    integrationName: 'PostHog',
    scope: 'posthog:read',
    mintScopes: ['posthog:read'],
  },
  notion: {
    prefix: 'notion.',
    integrationType: 'notion',
    integrationName: 'Notion',
    scope: 'notion:read',
    mintScopes: ['notion:read'],
  },
  gmail: {
    prefix: 'gmail.',
    integrationType: 'gmail',
    integrationName: 'Gmail',
    scope: 'gmail:read',
    mintScopes: ['gmail:read'],
  },
  github: {
    prefix: 'github.',
    integrationType: 'github',
    integrationName: 'GitHub',
    scope: 'github:read',
    mintScopes: ['github:read'],
  },
};

/** The gateway's memory tools act on the user's own memories, not an integration. */
const MEMORY_PROVIDER_CONFIG: McpProviderConfig = {
  prefix: 'memory.',
  integrationType: 'memory',
  integrationName: 'Flow memory',
  scope: MEMORY_READ_SCOPE,
  mintScopes: [MEMORY_READ_SCOPE],
};

const NOTION_WRITE_MCP_TOOLS = new Set<McpToolName>([
  'notion.create_page',
  'notion.append_to_page',
  'notion.update_page_properties',
]);

// Both status checks are awaited on every chat/agent request (see
// resolveOrganizationToolSettings), so a hung gateway socket must never be
// allowed to stall the whole request — bound it like the other clients do.
const STATUS_CHECK_TIMEOUT_MS = 8000;
const MCP_ACCEPT_HEADER = 'application/json, text/event-stream';
// Connector tools are listed on every chat request: keep the list briefly,
// and remember a failed listing for less time so a recovered gateway is
// picked up quickly without hammering one that is down.
const CONNECTOR_TOOLS_CACHE_TTL_MS = 60_000;
const CONNECTOR_TOOLS_FAILURE_TTL_MS = 15_000;
const MAX_CONNECTOR_TOOLS_CACHE_ENTRIES = 5_000;
// Remote tool metadata goes straight into the model's tool list, so bound it:
// a huge description or schema would crowd out the prompt, and an unbounded
// tool list would too. The total budget caps a provider's whole list, since
// 100 tools just under the per-tool limits would still be ~1.6 MB.
const MAX_CONNECTOR_DESCRIPTION_LENGTH = 1_500;
const MAX_CONNECTOR_SCHEMA_BYTES = 16 * 1024;
const MAX_CONNECTOR_TOOLS_PER_PROVIDER = 100;
const MAX_CONNECTOR_METADATA_BYTES_PER_PROVIDER = 128 * 1024;

/** A remote MCP connector tool as Flow exposes it. */
export interface ConnectorToolDescriptor {
  /** Gateway MCP name, e.g. `linear.create_issue`. */
  mcpName: string;
  /** Flow tool name: `linear_create_issue`, or `prepare_linear_create_issue` for writes. */
  toolName: string;
  providerId: string;
  providerName: string;
  /** True only when the remote server marks the tool `readOnlyHint: true`. */
  readOnly: boolean;
  description: string;
  /** The remote tool's JSON input schema. */
  inputSchema: Record<string, unknown>;
}

/**
 * What one tools/list returned for the user: their connector tools and, when
 * the gateway's memory store offers them, the memory tools.
 */
interface GatewayToolListing {
  connectorTools: ConnectorToolDescriptor[];
  memoryTools: ConnectorToolDescriptor[];
}

const EMPTY_GATEWAY_TOOL_LISTING: GatewayToolListing = { connectorTools: [], memoryTools: [] };

/** The gateway answered the token request with an error status. */
class McpTokenMintError extends Error {
  constructor(readonly status: number) {
    super('Failed to mint internal MCP token');
  }

  /** 400 (invalid_scope) or 403: the gateway won't grant the scopes asked for. */
  get isScopeRefusal(): boolean {
    return this.status === 400 || this.status === 403;
  }
}

/** What Flow knows about a connector write besides the remote arguments. */
export interface ConnectorWriteContext {
  /** The meeting action item a create-issue call files, if the model named one. */
  meetingActionId?: string;
}

/**
 * Create-issue writes take Flow's own `meetingActionId` argument, unless the
 * remote schema already has a property of that name.
 */
function tracksMeetingAction(descriptor: ConnectorToolDescriptor): boolean {
  if (descriptor.readOnly || !isConnectorCreateIssueTool(descriptor.mcpName)) return false;
  const properties = descriptor.inputSchema.properties;
  return !(isPlainRecord(properties) && MEETING_ACTION_ID_ARG in properties);
}

function withMeetingActionIdArg(schema: Record<string, unknown>): Record<string, unknown> {
  if (!isObjectRootSchema(schema)) return schema;
  return {
    ...schema,
    properties: {
      ...(schema.properties as Record<string, unknown> | undefined),
      [MEETING_ACTION_ID_ARG]: {
        type: 'string',
        description:
          'Only when the request names a meeting action item id: that id. Links the issue to the action item; it is not sent to the provider.',
      },
    },
  };
}

/** A remote tool as tools/list returns it, before any checks. */
interface RemoteConnectorTool {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: unknown } | null;
}

type NamedRemoteConnectorTool = RemoteConnectorTool & { name: string };

/**
 * The order tools claim a provider's limits in: creates first, then other
 * writes, then reads, each by name. A tight budget then drops reads before
 * create_issue, whatever order the remote listed them in.
 */
function connectorToolRank(tool: NamedRemoteConnectorTool): number {
  if (tool.annotations?.readOnlyHint === true) return 2;
  return tool.name.includes('create') ? 0 : 1;
}

function compareConnectorTools(a: NamedRemoteConnectorTool, b: NamedRemoteConnectorTool): number {
  const byRank = connectorToolRank(a) - connectorToolRank(b);
  if (byRank !== 0) return byRank;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function isNamedRemoteConnectorTool(entry: unknown): entry is NamedRemoteConnectorTool {
  return (
    Boolean(entry) &&
    typeof entry === 'object' &&
    typeof (entry as RemoteConnectorTool).name === 'string'
  );
}

/** Used when a remote tool has no usable input schema of its own. */
const PERMISSIVE_OBJECT_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Tool input schemas must describe an object: `type: 'object'`, with object `properties` if any. */
export function isObjectRootSchema(schema: unknown): schema is Record<string, unknown> {
  if (!isPlainRecord(schema) || schema.type !== 'object') return false;
  return schema.properties === undefined || isPlainRecord(schema.properties);
}

/**
 * Caps a remote tool description at MAX_CONNECTOR_DESCRIPTION_LENGTH code
 * points, marking the cut with an ellipsis. Cutting on code points never
 * leaves half a surrogate pair (an emoji) at the end.
 */
export function truncateConnectorDescription(description: string): string {
  // No more than two UTF-16 units per code point, so this prefix is enough.
  const codePoints = Array.from(description.slice(0, MAX_CONNECTOR_DESCRIPTION_LENGTH * 2 + 2));
  if (codePoints.length <= MAX_CONNECTOR_DESCRIPTION_LENGTH) return description;
  const kept = codePoints.slice(0, MAX_CONNECTOR_DESCRIPTION_LENGTH - 1).join('');
  return `${kept.trimEnd()}…`;
}

/**
 * Converts a remote tool's JSON input schema to the zod schema ToolDefinition
 * needs. A schema zod can't represent, or one whose root isn't an object,
 * falls back to any object, so the gateway and the remote server still
 * validate the arguments.
 */
export function connectorInputSchema(schema: Record<string, unknown>): z.ZodType<unknown> {
  if (!isObjectRootSchema(schema)) return z.record(z.string(), z.unknown());
  try {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    return z.record(z.string(), z.unknown());
  }
}

function connectorProviderConfig(provider: McpConnectorProvider): McpProviderConfig {
  return {
    prefix: `${provider.id}.`,
    integrationType: `mcp_${provider.id}`,
    integrationName: provider.displayName,
    scope: provider.readScope,
    mintScopes: [provider.readScope],
  };
}

function providerForTool(toolName: McpToolName): McpProviderConfig {
  if (toolName.startsWith('notion.')) return PROVIDER_CONFIGS.notion;
  if (toolName.startsWith('gmail.')) return PROVIDER_CONFIGS.gmail;
  if (toolName.startsWith('github.')) return PROVIDER_CONFIGS.github;
  return PROVIDER_CONFIGS.posthog;
}

/** Least privilege: only confirmed write executions mint the write scope. */
function mintScopesForTool(provider: McpProviderConfig, toolName: McpToolName): string[] {
  if (NOTION_WRITE_MCP_TOOLS.has(toolName)) {
    return ['notion:read', 'notion:write'];
  }
  if (toolName === 'github.propose_action') {
    return ['github:read', 'write:propose'];
  }
  return provider.mintScopes;
}

const PROJECT_SCOPED_POSTHOG_TOOLS = new Set<McpToolName>([
  'posthog.project_status',
  'posthog.list_dashboards',
  'posthog.get_dashboard',
  'posthog.list_insights',
  'posthog.get_insight',
  'posthog.ask_analytics',
  'posthog.validate_query',
  'posthog.run_query',
  'posthog.list_errors',
  'posthog.get_error',
  'posthog.web_analytics_digest',
  'posthog.llm_cost_summary',
]);

@Injectable()
export class McpToolBridgeClient {
  private readonly logger = new Logger(McpToolBridgeClient.name);
  private readonly gatewayUrl: string | undefined;
  private readonly internalKey: string | undefined;
  private readonly discoveryCache = new Map<string, { expiresAt: number; tools: Set<string> }>();
  private readonly connectorToolsCache = new Map<
    string,
    { expiresAt: number; listing: GatewayToolListing }
  >();
  // Connector and memory tools come from one tools/list; both are asked for
  // at once on every chat request, so share the call that is already running.
  private readonly gatewayToolsInFlight = new Map<string, Promise<GatewayToolListing>>();

  constructor(private readonly config: ConfigService) {
    this.gatewayUrl = this.config.get<string>('API_GATEWAY_URL');
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY');
  }

  buildPosthogTools(ctx: McpBridgeContext): Record<string, ToolDefinition> {
    const projectIdSchema = this.projectIdSchema(ctx);
    return {
      posthogListProjects: this.tool(
        'List PostHog projects available to the connected account. Use this before project-scoped PostHog tools when no projectId is known.',
        z.object({}),
        ctx,
        'posthog.list_projects',
      ),
      posthogProjectStatus: this.tool(
        'Verify PostHog project metadata/access. This is not a product-health or latest-status signal; for project health use web analytics, errors, insights, and analytics query tools.',
        z.object({ projectId: projectIdSchema }),
        ctx,
        'posthog.project_status',
      ),
      posthogListDashboards: this.tool(
        'List PostHog dashboards.',
        z.object({
          projectId: projectIdSchema,
          limit: z.number().int().min(1).max(100).default(20).optional(),
        }),
        ctx,
        'posthog.list_dashboards',
      ),
      posthogGetDashboard: this.tool(
        'Get one PostHog dashboard.',
        z.object({
          projectId: projectIdSchema,
          dashboardId: z.union([z.string(), z.number()]),
        }),
        ctx,
        'posthog.get_dashboard',
      ),
      posthogListInsights: this.tool(
        'List PostHog saved insights.',
        z.object({
          projectId: projectIdSchema,
          limit: z.number().int().min(1).max(100).default(20).optional(),
        }),
        ctx,
        'posthog.list_insights',
      ),
      posthogGetInsight: this.tool(
        'Get one PostHog saved insight.',
        z.object({
          projectId: projectIdSchema,
          insightId: z.union([z.string(), z.number()]),
        }),
        ctx,
        'posthog.get_insight',
      ),
      posthogAskAnalytics: this.tool(
        'Ask an analytics question against one PostHog project. For precise source/referrer week-over-week comparisons, prefer posthogRunQuery with a WebStatsTableQuery or HogQL query.',
        z.object({ projectId: projectIdSchema, question: z.string().min(1) }),
        ctx,
        'posthog.ask_analytics',
      ),
      posthogValidateQuery: this.tool(
        'Validate a HogQL query without executing it.',
        z.object({ projectId: projectIdSchema, query: z.string().min(1) }),
        ctx,
        'posthog.validate_query',
      ),
      posthogRunQuery: this.tool(
        'Run a read-only PostHog query. Use this for precise source/referrer, week-over-week, breakdown, and comparison questions when exact numbers are needed.',
        z.object({
          projectId: projectIdSchema,
          query: z.union([z.string(), z.record(z.string(), z.unknown())]),
        }),
        ctx,
        'posthog.run_query',
      ),
      posthogListErrors: this.tool(
        'List PostHog error tracking issues.',
        z.object({
          projectId: projectIdSchema,
          limit: z.number().int().min(1).max(100).default(20).optional(),
        }),
        ctx,
        'posthog.list_errors',
      ),
      posthogGetError: this.tool(
        'Get one PostHog error tracking issue.',
        z.object({
          projectId: projectIdSchema,
          issueId: z.union([z.string(), z.number()]),
        }),
        ctx,
        'posthog.get_error',
      ),
      posthogWebAnalyticsDigest: this.tool(
        'Get PostHog web analytics digest.',
        z.object({ projectId: projectIdSchema }),
        ctx,
        'posthog.web_analytics_digest',
      ),
      posthogLlmCostSummary: this.tool(
        'Get PostHog LLM analytics cost summary.',
        z.object({
          projectId: projectIdSchema,
          days: z.number().int().min(1).max(90).default(7).optional(),
        }),
        ctx,
        'posthog.llm_cost_summary',
      ),
      posthogSearchDocs: this.tool(
        'Search PostHog documentation.',
        z.object({ query: z.string().min(1) }),
        ctx,
        'posthog.search_docs',
      ),
    };
  }

  buildGithubTools(ctx: McpBridgeContext): Record<string, ToolDefinition> {
    const repository = z.string().min(1).describe('Repository in owner/repo format');
    return {
      githubListRepositories: this.tool(
        'List repositories available to the connected GitHub App installation.',
        z.object({ limit: z.number().int().min(1).max(100).default(20).optional() }),
        ctx,
        'github.list_repositories',
      ),
      githubSearchIssues: this.tool(
        'Search GitHub issues in connected repositories.',
        z.object({
          query: z.string().min(1),
          repository: repository.optional(),
          state: z.enum(['open', 'closed', 'all']).optional(),
          limit: z.number().int().min(1).max(100).default(20).optional(),
        }),
        ctx,
        'github.search_issues',
      ),
      githubGetIssue: this.tool(
        'Get one GitHub issue by repository and issue number.',
        z.object({
          repository,
          issueNumber: z.number().int().positive(),
        }),
        ctx,
        'github.get_issue',
      ),
      githubSearchPullRequests: this.tool(
        'Search GitHub pull requests in connected repositories.',
        z.object({
          query: z.string().min(1),
          repository: repository.optional(),
          state: z.enum(['open', 'closed', 'all']).optional(),
          limit: z.number().int().min(1).max(100).default(20).optional(),
        }),
        ctx,
        'github.search_pull_requests',
      ),
      githubGetPullRequest: this.tool(
        'Get one GitHub pull request by repository and pull number.',
        z.object({
          repository,
          pullNumber: z.number().int().positive(),
        }),
        ctx,
        'github.get_pull_request',
      ),
      githubGetFile: this.tool(
        'Read a file from a connected GitHub repository.',
        z.object({
          repository,
          path: z.string().min(1),
          ref: z.string().min(1).optional(),
        }),
        ctx,
        'github.get_file',
      ),
      githubListWorkflowRuns: this.tool(
        'List recent GitHub Actions workflow runs for a repository.',
        z.object({
          repository,
          limit: z.number().int().min(1).max(50).default(20).optional(),
        }),
        ctx,
        'github.list_workflow_runs',
      ),
      githubProposeAction: this.tool(
        'Create a pending coding-agent proposal. Does not launch a coding agent (Cursor, Tembo, or Devin) until approved.',
        z.object({
          actionType: z.string().min(1).default('launch_implementation'),
          payload: z.record(z.string(), z.unknown()).optional(),
        }),
        ctx,
        'github.propose_action',
      ),
    };
  }

  buildNotionTools(ctx: McpBridgeContext): Record<string, ToolDefinition> {
    return {
      searchNotion: this.tool(
        'Search Notion pages and databases by title in the connected workspace. Notion search only matches page/database titles, not body text — search first, then read matching pages with getNotionPage.',
        z.object({
          query: z.string().min(1).describe('Title text to search for'),
          limit: z.number().int().min(1).max(25).optional(),
          objectType: z
            .enum(['page', 'data_source'])
            .optional()
            .describe('Restrict results to pages or databases'),
        }),
        ctx,
        'notion.search',
      ),
      getNotionPage: this.tool(
        'Fetch a Notion page by ID or URL. Returns title, url, flattened properties, and the page body as markdown.',
        z.object({
          pageId: z.string().min(1).describe('Notion page ID or URL'),
          maxBlocks: z.number().int().min(1).max(1000).optional(),
        }),
        ctx,
        'notion.get_page',
      ),
      getNotionDataSource: this.tool(
        'Fetch a Notion database schema (property names, types, and select/status options). Call this before querying with filters or preparing database-row writes.',
        z.object({
          dataSourceId: z.string().min(1).optional(),
          databaseId: z.string().min(1).optional().describe('Database ID or URL'),
        }),
        ctx,
        'notion.get_data_source',
      ),
      queryNotionDataSource: this.tool(
        'Query rows of a Notion database with optional Notion filter/sorts JSON. Returns rows with flattened property values and a nextCursor for pagination.',
        z.object({
          dataSourceId: z.string().min(1).optional(),
          databaseId: z.string().min(1).optional(),
          filter: z.record(z.string(), z.unknown()).optional(),
          sorts: z.array(z.record(z.string(), z.unknown())).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: z.string().min(1).optional(),
        }),
        ctx,
        'notion.query_data_source',
      ),
    };
  }

  buildGmailTools(ctx: McpBridgeContext): Record<string, ToolDefinition> {
    return {
      gmailGetProfile: this.tool(
        'Get the connected Gmail mailbox profile and message/thread counts. This is read-only and only accesses the current user mailbox.',
        z.object({}),
        ctx,
        'gmail.get_profile',
      ),
      gmailListLabels: this.tool(
        'List Gmail system and user labels in the current user mailbox. This is read-only.',
        z.object({}),
        ctx,
        'gmail.list_labels',
      ),
      gmailSearchMessages: this.tool(
        'Search the current user Gmail mailbox using Gmail search syntax, labels, and pagination. Returns email bodies and attachment metadata. Read-only.',
        z.object({
          query: z
            .string()
            .min(1)
            .optional()
            .describe('Gmail search syntax, for example from:alice newer_than:7d'),
          labelIds: z.array(z.string().min(1)).max(25).optional(),
          maxResults: z.number().int().min(1).max(25).optional(),
          pageToken: z.string().min(1).optional(),
        }),
        ctx,
        'gmail.search_messages',
      ),
      gmailGetMessage: this.tool(
        'Read one Gmail message by ID, including headers, body, labels, and attachment metadata. Read-only.',
        z.object({ messageId: z.string().min(1) }),
        ctx,
        'gmail.get_message',
      ),
      gmailGetThread: this.tool(
        'Read a Gmail conversation thread by ID, including returned message bodies and attachment metadata. Read-only.',
        z.object({ threadId: z.string().min(1) }),
        ctx,
        'gmail.get_thread',
      ),
      gmailGetAttachment: this.tool(
        'Read bounded attachment bytes by Gmail message ID and attachment ID. Use message or thread attachment metadata first. Read-only.',
        z.object({
          messageId: z.string().min(1),
          attachmentId: z.string().min(1),
          maxBytes: z.number().int().min(1).max(1_000_000).optional(),
        }),
        ctx,
        'gmail.get_attachment',
      ),
    };
  }

  /**
   * Executes a Notion write tool. Used by the chat confirm-action dispatch —
   * write tools are never exposed to the model directly; they run behind the
   * prepare -> confirm flow.
   */
  async callNotionTool(
    ctx: McpBridgeContext,
    toolName: NotionWriteToolName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return this.callTool(ctx, toolName, args);
  }

  /** Notion connections are per-user (unlike org-scoped PostHog). */
  async getNotionStatus(
    userId: string,
  ): Promise<{ isConnected: boolean; workspaceName?: string; error?: string }> {
    if (!this.gatewayUrl || !this.internalKey) {
      return { isConnected: false, error: 'Notion bridge is not configured' };
    }

    try {
      const response = await fetch(`${this.gatewayUrl}/internal/notion/status`, {
        method: 'GET',
        headers: {
          'x-internal-key': this.internalKey,
          'x-user-id': userId,
        },
        signal: AbortSignal.timeout(STATUS_CHECK_TIMEOUT_MS),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        status?: string;
        workspaceName?: string;
        error?: string;
      };
      if (!response.ok) {
        return {
          isConnected: false,
          error: payload.error ?? `Notion status failed with ${response.status}`,
        };
      }
      return {
        isConnected: payload.status === 'connected',
        workspaceName: payload.workspaceName,
      };
    } catch (error) {
      this.logger.warn(`Failed to check Notion status: ${String(error)}`);
      return { isConnected: false, error: 'Failed to check Notion status' };
    }
  }

  private projectIdSchema(ctx: McpBridgeContext): z.ZodType<string | undefined> {
    void ctx;
    return z.string().min(1).optional();
  }

  async getGithubStatus(organizationId: string): Promise<{ isConnected: boolean; error?: string }> {
    if (!this.gatewayUrl || !this.internalKey) {
      return { isConnected: false, error: 'GitHub bridge is not configured' };
    }

    try {
      const response = await fetch(`${this.gatewayUrl}/internal/github/status`, {
        method: 'GET',
        headers: {
          'x-internal-key': this.internalKey,
          'x-organization-id': organizationId,
        },
        signal: AbortSignal.timeout(STATUS_CHECK_TIMEOUT_MS),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        connected?: boolean;
        isConnected?: boolean;
        error?: string;
      };
      if (!response.ok) {
        return {
          isConnected: false,
          error: payload.error ?? `GitHub status failed with ${response.status}`,
        };
      }
      return {
        isConnected: payload.connected === true || payload.isConnected === true,
        error: payload.error,
      };
    } catch (error) {
      this.logger.warn(`Failed to check GitHub status: ${String(error)}`);
      return { isConnected: false, error: 'Failed to check GitHub status' };
    }
  }

  async getPosthogStatus(organizationId: string): Promise<PosthogBridgeStatus> {
    if (!this.gatewayUrl || !this.internalKey) {
      return { isConnected: false, error: 'PostHog bridge is not configured' };
    }

    try {
      const response = await fetch(`${this.gatewayUrl}/internal/posthog/status`, {
        method: 'GET',
        headers: {
          'x-internal-key': this.internalKey,
          'x-organization-id': organizationId,
        },
        signal: AbortSignal.timeout(STATUS_CHECK_TIMEOUT_MS),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        connected?: boolean;
        status?: string;
        organizationId?: string | null;
        organizationName?: string | null;
        projectId?: string | null;
        projectName?: string | null;
        error?: string;
        lastValidationError?: string | null;
      };
      if (!response.ok) {
        return {
          isConnected: false,
          status: payload.status,
          error:
            payload.lastValidationError ??
            payload.error ??
            `PostHog status failed with ${response.status}`,
        };
      }
      return {
        isConnected: payload.connected === true || payload.status === 'connected',
        status: payload.status,
        organizationId: payload.organizationId,
        organizationName: payload.organizationName,
        projectId: payload.projectId,
        projectName: payload.projectName,
        error: payload.lastValidationError ?? payload.error,
      };
    } catch (error) {
      this.logger.warn(`Failed to check PostHog status: ${String(error)}`);
      return { isConnected: false, error: 'Failed to check PostHog status' };
    }
  }

  /**
   * The current user's remote MCP connector tools (MCP_CONNECTOR_PROVIDERS)
   * from the gateway's tools/list, cached per user. Never throws: when the
   * gateway is down or unconfigured, Flow just has no connector tools.
   */
  async listConnectorTools(ctx: McpBridgeContext): Promise<ConnectorToolDescriptor[]> {
    return (await this.listGatewayTools(ctx)).connectorTools;
  }

  /**
   * The gateway's memory tools (`memory.list/read/write/delete`) for the
   * current user, from the same cached tools/list as the connector tools.
   * Empty while the gateway's memory store does not offer them.
   */
  async listMemoryTools(ctx: McpBridgeContext): Promise<ConnectorToolDescriptor[]> {
    return (await this.listGatewayTools(ctx)).memoryTools;
  }

  private async listGatewayTools(ctx: McpBridgeContext): Promise<GatewayToolListing> {
    if (!this.gatewayUrl || !this.internalKey) return EMPTY_GATEWAY_TOOL_LISTING;

    const cacheKey = this.connectorCacheKey(ctx);
    const cached = this.connectorToolsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.listing;

    const running = this.gatewayToolsInFlight.get(cacheKey);
    if (running) return running;
    const listing = this.loadGatewayTools(ctx, cacheKey).finally(() =>
      this.gatewayToolsInFlight.delete(cacheKey),
    );
    this.gatewayToolsInFlight.set(cacheKey, listing);
    return listing;
  }

  private async loadGatewayTools(
    ctx: McpBridgeContext,
    cacheKey: string,
  ): Promise<GatewayToolListing> {
    let listing = EMPTY_GATEWAY_TOOL_LISTING;
    try {
      listing = await this.fetchConnectorTools(ctx);
    } catch (error) {
      this.logger.warn(`Listing MCP connector tools failed: ${String(error)}`);
    }
    // No connector tools usually means "not connected yet": keep that only
    // briefly, so a user who connects Linear right after isn't told to connect
    // for a minute. The memory tools don't count: they are there either way.
    const ttlMs =
      listing.connectorTools.length === 0
        ? CONNECTOR_TOOLS_FAILURE_TTL_MS
        : CONNECTOR_TOOLS_CACHE_TTL_MS;

    if (this.connectorToolsCache.size >= MAX_CONNECTOR_TOOLS_CACHE_ENTRIES) {
      const oldest = this.connectorToolsCache.keys().next().value;
      if (oldest !== undefined) this.connectorToolsCache.delete(oldest);
    }
    this.connectorToolsCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, listing });
    return listing;
  }

  /**
   * Flow tools for the given connector tools. Reads call the gateway. Writes
   * only call `prepareWrite`, which stores a pending action: the upstream call
   * runs later through callConnectorTool, once the user confirms.
   */
  buildConnectorTools(
    ctx: McpBridgeContext,
    descriptors: ConnectorToolDescriptor[],
    prepareWrite: (
      descriptor: ConnectorToolDescriptor,
      args: Record<string, unknown>,
      context: ConnectorWriteContext,
    ) => Promise<unknown>,
  ): Record<string, ToolDefinition> {
    const tools: Record<string, ToolDefinition> = {};
    for (const descriptor of descriptors) {
      const tracksAction = tracksMeetingAction(descriptor);
      tools[descriptor.toolName] = {
        description: descriptor.readOnly
          ? descriptor.description
          : `${descriptor.description}\n\nChanges ${descriptor.providerName}: returns a preview, and nothing runs until the user confirms.`,
        inputSchema: connectorInputSchema(
          tracksAction ? withMeetingActionIdArg(descriptor.inputSchema) : descriptor.inputSchema,
        ),
        execute: async (args: unknown) => {
          const normalizedArgs = this.normalizeToolArgs(args);
          if (descriptor.readOnly) {
            return this.callConnectorTool(ctx, descriptor.mcpName, normalizedArgs, {
              write: false,
            });
          }
          if (!tracksAction) return prepareWrite(descriptor, normalizedArgs, {});
          const { [MEETING_ACTION_ID_ARG]: meetingActionId, ...remoteArgs } = normalizedArgs;
          return prepareWrite(descriptor, remoteArgs, {
            meetingActionId: parseMeetingActionId(meetingActionId),
          });
        },
      };
    }
    return tools;
  }

  /**
   * Runs a connector tool (`linear.create_issue`) through the gateway. Only
   * confirmed pending actions pass `write: true`, which adds the provider's
   * write scope to the token.
   */
  async callConnectorTool(
    ctx: McpBridgeContext,
    mcpName: string,
    args: Record<string, unknown>,
    options: { write: boolean },
  ): Promise<unknown> {
    const connector = connectorProviderForMcpName(mcpName);
    if (!connector) throw new Error(`${mcpName} is not a connector tool`);
    const provider = connectorProviderConfig(connector);
    if (!this.gatewayUrl || !this.internalKey) {
      return this.connectPrompt(
        provider,
        `${connector.displayName} tools are not configured for this environment.`,
        mcpName,
      );
    }

    const scopes = options.write
      ? [connector.readScope, connector.writeScope]
      : [connector.readScope];
    try {
      const token = await this.mintToken(ctx, scopes);
      const result = await this.postToolCall(token, provider, mcpName, args);
      return this.withConnectorSettingsHint(ctx, connector, result);
    } catch (error) {
      this.logger.warn(`${connector.displayName} MCP tool ${mcpName} failed: ${String(error)}`);
      return this.toolError(mcpName, error, provider);
    }
  }

  /**
   * Flow tools for the gateway's memory tools (listMemoryTools). They run
   * straight away: they only read or change the user's own memories.
   */
  buildMemoryTools(
    ctx: McpBridgeContext,
    descriptors: ConnectorToolDescriptor[],
  ): Record<string, ToolDefinition> {
    const tools: Record<string, ToolDefinition> = {};
    for (const descriptor of descriptors) {
      tools[descriptor.toolName] = {
        description: descriptor.description,
        inputSchema: connectorInputSchema(descriptor.inputSchema),
        execute: async (args: unknown) =>
          this.callMemoryTool(ctx, descriptor.mcpName, this.normalizeToolArgs(args)),
      };
    }
    return tools;
  }

  /**
   * Runs a gateway memory tool. Reads mint `memory:read`; `memory.write` and
   * `memory.delete` also mint `memory:write`, which the gateway only grants
   * when asked for by name.
   */
  async callMemoryTool(
    ctx: McpBridgeContext,
    mcpName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const memoryTool = flowMemoryToolForMcpName(mcpName);
    if (!memoryTool) throw new Error(`${mcpName} is not a memory tool`);
    if (!this.gatewayUrl || !this.internalKey) {
      return this.toolError(
        mcpName,
        'Flow memory is not configured for this environment.',
        MEMORY_PROVIDER_CONFIG,
      );
    }

    const scopes = memoryTool.write
      ? [MEMORY_READ_SCOPE, MEMORY_WRITE_SCOPE]
      : [MEMORY_READ_SCOPE];
    try {
      const token = await this.mintToken(ctx, scopes);
      return await this.postToolCall(token, MEMORY_PROVIDER_CONFIG, mcpName, args);
    } catch (error) {
      this.logger.warn(`Memory MCP tool ${mcpName} failed: ${String(error)}`);
      return this.toolError(mcpName, error, MEMORY_PROVIDER_CONFIG);
    }
  }

  private async fetchConnectorTools(ctx: McpBridgeContext): Promise<GatewayToolListing> {
    // The gateway hides write tools from a token without the write scope, so
    // this token carries both, and the memory scopes for the memory tools. It
    // is only used for tools/list; every call mints its own token with just
    // the scopes that call needs.
    const connectorScopes = MCP_CONNECTOR_PROVIDERS.flatMap((provider) => [
      provider.readScope,
      provider.writeScope,
    ]);
    let signal = AbortSignal.timeout(STATUS_CHECK_TIMEOUT_MS);
    let token: string;
    try {
      token = await this.mintToken(
        ctx,
        [...connectorScopes, MEMORY_READ_SCOPE, MEMORY_WRITE_SCOPE],
        signal,
      );
    } catch (error) {
      // A gateway that refuses the memory scopes must not cost the user their
      // connector tools: list once more without them (and so without memory
      // tools). A timeout or network error would fail the same way again.
      if (!(error instanceof McpTokenMintError && error.isScopeRefusal)) throw error;
      this.logger.warn(
        `The gateway refused the memory scopes (${error.status}), listing without them`,
      );
      signal = AbortSignal.timeout(STATUS_CHECK_TIMEOUT_MS);
      token = await this.mintToken(ctx, connectorScopes, signal);
    }
    const response = await fetch(`${this.gatewayUrl}/api/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: MCP_ACCEPT_HEADER,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `connector_tools_${Date.now()}`,
        method: 'tools/list',
        params: {},
      }),
      signal,
    });
    if (!response.ok) {
      throw new Error(`MCP connector tool discovery failed (${response.status})`);
    }
    const payload = (await response.json().catch(() => ({}))) as {
      result?: { tools?: unknown[] };
    };

    const descriptors: ConnectorToolDescriptor[] = [];
    const memoryTools: ConnectorToolDescriptor[] = [];
    // Flow tool name → the remote name that claimed it, to report collisions.
    const seen = new Map<string, string>();
    const perProvider = new Map<string, number>();
    const overLimit = new Set<string>();
    const providerBytes = new Map<string, number>();
    const overBudget = new Set<string>();
    const remoteTools = (payload.result?.tools ?? [])
      .filter(isNamedRemoteConnectorTool)
      .sort(compareConnectorTools);
    for (const tool of remoteTools) {
      const memoryTool = flowMemoryToolForMcpName(tool.name);
      if (memoryTool) {
        memoryTools.push({
          mcpName: tool.name,
          toolName: memoryTool.toolName,
          providerId: MEMORY_PROVIDER_CONFIG.integrationType,
          providerName: MEMORY_PROVIDER_CONFIG.integrationName,
          readOnly: !memoryTool.write,
          description: truncateConnectorDescription(
            withFlowMemoryToolNames(
              this.safeString(tool.description) ?? this.safeString(tool.title) ?? tool.name,
            ),
          ),
          inputSchema: isObjectRootSchema(tool.inputSchema)
            ? tool.inputSchema
            : PERMISSIVE_OBJECT_SCHEMA,
        });
        continue;
      }

      const connector = connectorProviderForMcpName(tool.name);
      if (!connector) continue;

      const readOnly = tool.annotations?.readOnlyHint === true;
      const toolName = connectorFlowToolName(tool.name, readOnly);
      const claimedBy = seen.get(toolName);
      if (claimedBy !== undefined) {
        this.logger.warn(
          `MCP connector tools ${claimedBy} and ${tool.name} both map to ${toolName}; keeping ${claimedBy}`,
        );
        continue;
      }

      let inputSchema = PERMISSIVE_OBJECT_SCHEMA;
      if (tool.inputSchema !== undefined && tool.inputSchema !== null) {
        if (isObjectRootSchema(tool.inputSchema)) {
          inputSchema = tool.inputSchema;
        } else {
          this.logger.warn(
            `MCP connector tool ${tool.name} has an input schema whose root is not an object; accepting any object instead`,
          );
        }
      }
      const schemaBytes = Buffer.byteLength(JSON.stringify(inputSchema), 'utf8');
      if (schemaBytes > MAX_CONNECTOR_SCHEMA_BYTES) {
        this.logger.warn(
          `Dropping MCP connector tool ${tool.name}: input schema is ${schemaBytes} bytes (limit ${MAX_CONNECTOR_SCHEMA_BYTES})`,
        );
        continue;
      }

      const count = perProvider.get(connector.id) ?? 0;
      if (count >= MAX_CONNECTOR_TOOLS_PER_PROVIDER) {
        if (!overLimit.has(connector.id)) {
          overLimit.add(connector.id);
          this.logger.warn(
            `${connector.displayName} lists more than ${MAX_CONNECTOR_TOOLS_PER_PROVIDER} MCP tools; ignoring the rest`,
          );
        }
        continue;
      }

      const description = truncateConnectorDescription(
        this.safeString(tool.description) ??
          this.safeString(tool.title) ??
          `${connector.displayName}: ${tool.name.slice(connector.id.length + 1)}`,
      );
      const metadataBytes = Buffer.byteLength(JSON.stringify(description), 'utf8') + schemaBytes;
      const usedBytes = providerBytes.get(connector.id) ?? 0;
      if (usedBytes + metadataBytes > MAX_CONNECTOR_METADATA_BYTES_PER_PROVIDER) {
        if (!overBudget.has(connector.id)) {
          overBudget.add(connector.id);
          this.logger.warn(
            `${connector.displayName} MCP tool metadata is over ${MAX_CONNECTOR_METADATA_BYTES_PER_PROVIDER} bytes; dropping ${tool.name} and any tool past the budget`,
          );
        }
        continue;
      }
      providerBytes.set(connector.id, usedBytes + metadataBytes);
      perProvider.set(connector.id, count + 1);
      seen.set(toolName, tool.name);

      descriptors.push({
        mcpName: tool.name,
        toolName,
        providerId: connector.id,
        providerName: connector.displayName,
        readOnly,
        description,
        inputSchema,
      });
    }
    return { connectorTools: descriptors, memoryTools };
  }

  /**
   * Points "not connected" replies at the place users connect connectors, and
   * drops the cached tool list so the next turn sees the current connection.
   */
  private withConnectorSettingsHint(
    ctx: McpBridgeContext,
    connector: McpConnectorProvider,
    result: unknown,
  ): unknown {
    if (!result || typeof result !== 'object') return result;
    const record = result as Record<string, unknown>;
    if (record.type !== 'connect_prompt') return result;

    this.connectorToolsCache.delete(this.connectorCacheKey(ctx));
    const reconnect = record.requiredAction === 'reconnect';
    return {
      ...record,
      settingsLocation: CONNECTORS_SETTINGS_LOCATION,
      message: reconnect
        ? `${connector.displayName} needs to be reconnected. Reconnect it in ${CONNECTORS_SETTINGS_LOCATION} and I'll continue.`
        : `${connector.displayName} isn't connected. Connect it in ${CONNECTORS_SETTINGS_LOCATION} and I'll continue.`,
    };
  }

  private connectorCacheKey(ctx: McpBridgeContext): string {
    return `${ctx.organizationId}:${ctx.userId}`;
  }

  async listPosthogProjects(ctx: McpBridgeContext): Promise<PosthogBridgeProject[]> {
    const result = await this.callTool(ctx, 'posthog.list_projects', {});
    if (result && typeof result === 'object') {
      const record = result as Record<string, unknown>;
      if (
        record.type === 'connect_prompt' ||
        record.type === 'access_prompt' ||
        record.type === 'tool_error'
      ) {
        const message =
          typeof record.message === 'string' && record.message.trim()
            ? record.message
            : 'PostHog project discovery failed';
        throw new Error(message);
      }
    }
    const projects = this.extractProjects(result);
    return projects.sort((a, b) => {
      const left = `${a.organizationName ?? ''}/${a.name}`.toLowerCase();
      const right = `${b.organizationName ?? ''}/${b.name}`.toLowerCase();
      return left.localeCompare(right);
    });
  }

  private tool(
    description: string,
    inputSchema: z.ZodType<unknown>,
    ctx: McpBridgeContext,
    mcpName: McpToolName,
  ): ToolDefinition {
    return {
      description,
      inputSchema,
      execute: async (args: unknown) =>
        this.callTool(ctx, mcpName, this.withPosthogProjectContext(ctx, mcpName, args)),
    };
  }

  private withPosthogProjectContext(
    ctx: McpBridgeContext,
    toolName: McpToolName,
    args: unknown,
  ): Record<string, unknown> {
    const normalizedArgs = this.normalizeToolArgs(args);
    if (
      PROJECT_SCOPED_POSTHOG_TOOLS.has(toolName) &&
      ctx.posthogProjectId &&
      !normalizedArgs.projectId
    ) {
      return { ...normalizedArgs, projectId: ctx.posthogProjectId };
    }
    return normalizedArgs;
  }

  private normalizeToolArgs(args: unknown): Record<string, unknown> {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      return args as Record<string, unknown>;
    }
    return {};
  }

  private async callTool(
    ctx: McpBridgeContext,
    toolName: McpToolName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const provider = providerForTool(toolName);
    if (!this.gatewayUrl || !this.internalKey) {
      return this.connectPrompt(
        provider,
        `${provider.integrationName} tools are not configured for this environment.`,
      );
    }

    const scopes = mintScopesForTool(provider, toolName);
    const token = await this.mintToken(ctx, scopes);
    const availableTools = await this.discoverTools(ctx, token, provider, scopes);
    if (!availableTools.has(toolName)) {
      if (provider.integrationType === 'posthog') {
        const status = await this.getPosthogStatus(ctx.organizationId);
        if (status.isConnected) {
          return this.accessPrompt(
            provider,
            'I can help with that, but you don\'t have access to PostHog yet. Ask an admin to enable it for your role.',
            toolName,
          );
        }
      }
      return this.connectPrompt(
        provider,
        `I can help with that, but ${provider.integrationName} isn't connected yet. Connect it and I'll continue.`,
      );
    }

    return this.postToolCall(token, provider, toolName, args);
  }

  /** Sends tools/call to the gateway and maps connect/access/error payloads. */
  private async postToolCall(
    token: string,
    provider: McpProviderConfig,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await fetch(`${this.gatewayUrl}/api/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: MCP_ACCEPT_HEADER,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `${provider.integrationType}_${Date.now()}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || payload.error) {
      this.logger.warn(
        `${provider.integrationName} MCP tool call failed: ${JSON.stringify(payload).slice(0, 500)}`,
      );
      const connectPrompt = this.connectPromptFromMcpPayload(
        payload.error ?? payload,
        toolName,
        provider,
      );
      if (connectPrompt) return connectPrompt;
      return this.toolError(toolName, payload.error ?? payload, provider, response.status);
    }
    const result = (payload.result as Record<string, unknown> | undefined) ?? payload;
    const connectPrompt = this.connectPromptFromMcpPayload(result, toolName, provider);
    if (connectPrompt) return connectPrompt;
    return result;
  }

  private async discoverTools(
    ctx: McpBridgeContext,
    token: string,
    provider: McpProviderConfig,
    scopes: string[],
  ): Promise<Set<string>> {
    // Scope is part of the key: a read-only token's tools/list omits write
    // tools, so read and write discoveries must never share a cache entry.
    const cacheKey = `${ctx.organizationId}:${ctx.userId}:${provider.integrationType}:${scopes.join(',')}`;
    const cached = this.discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.tools;

    const response = await fetch(`${this.gatewayUrl}/api/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: MCP_ACCEPT_HEADER,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `tools_${Date.now()}`,
        method: 'tools/list',
        params: {},
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      result?: { tools?: Array<{ name?: string }> };
    };
    if (!response.ok) {
      this.logger.warn(
        `${provider.integrationName} MCP tool discovery failed with HTTP ${response.status}`,
      );
      throw new Error(`${provider.integrationName} MCP tool discovery failed (${response.status})`);
    }
    const tools = new Set(
      (payload.result?.tools ?? [])
        .map((tool) => tool.name)
        .filter((name): name is string => Boolean(name?.startsWith(provider.prefix))),
    );
    // An empty provider result can mean access was denied at discovery time.
    // Do not cache that negative answer: an admin may enable the member's role
    // immediately afterward, and the next query must observe the new policy.
    // Successful discoveries remain cached; calls are still authorized again
    // by the gateway if access is later revoked.
    if (tools.size > 0) {
      this.discoveryCache.set(cacheKey, { expiresAt: Date.now() + 60_000, tools });
    }
    return tools;
  }

  private extractProjects(result: unknown): PosthogBridgeProject[] {
    const payload = this.unwrapMcpResult(result);
    const candidates = Array.isArray(payload)
      ? payload
      : payload && typeof payload === 'object' && Array.isArray((payload as { projects?: unknown }).projects)
        ? ((payload as { projects: unknown[] }).projects ?? [])
        : [];

    const seen = new Set<string>();
    const projects: PosthogBridgeProject[] = [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const record = candidate as Record<string, unknown>;
      const id = this.safeString(record.id ?? record.projectId ?? record.project_id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      projects.push({
        id,
        name:
          this.safeString(record.name ?? record.projectName ?? record.project_name) ?? 'Unnamed project',
        organizationId: this.safeString(
          record.organizationId ?? record.organization_id ?? record.orgId ?? record.org_id,
        ),
        organizationName: this.safeString(
          record.organizationName ??
            record.organization_name ??
            record.orgName ??
            record.org_name,
        ),
      });
    }
    return projects;
  }

  private unwrapMcpResult(result: unknown): unknown {
    if (!result || typeof result !== 'object') return result;
    const record = result as Record<string, unknown>;
    if ('structuredContent' in record) return record.structuredContent;
    if ('content' in record && Array.isArray(record.content)) {
      for (const item of record.content) {
        if (!item || typeof item !== 'object') continue;
        const text = (item as { text?: unknown }).text;
        if (typeof text !== 'string') continue;
        try {
          return JSON.parse(text);
        } catch {
          return result;
        }
      }
    }
    return result;
  }

  private safeString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private async mintToken(
    ctx: McpBridgeContext,
    scopes: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await fetch(`${this.gatewayUrl}/internal/mcp/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-key': this.internalKey!,
      },
      body: JSON.stringify({
        userId: ctx.userId,
        organizationId: ctx.organizationId,
        scopes,
        clientId: 'collabute-meeting-service',
        clientName: 'Collabute Meeting Service',
      }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new McpTokenMintError(response.status);
    }
    const data = (await response.json()) as { accessToken?: string };
    if (!data.accessToken) throw new Error('Missing internal MCP token');
    return data.accessToken;
  }

  private connectPrompt(
    provider: McpProviderConfig,
    message: string,
    toolName?: string,
    options?: {
      reason?: string;
      requiredAction?: string;
      notConnected?: boolean;
    },
  ): Record<string, unknown> {
    return {
      type: 'connect_prompt',
      notConnected: options?.notConnected ?? true,
      integrationType: provider.integrationType,
      integrationName: provider.integrationName,
      reason: options?.reason ?? 'not_connected',
      requiredAction: options?.requiredAction ?? 'connect',
      scope: provider.scope,
      toolName,
      message,
    };
  }

  private accessPrompt(
    provider: McpProviderConfig,
    message: string,
    toolName?: string,
  ): Record<string, unknown> {
    return {
      type: 'access_prompt',
      notConnected: false,
      integrationType: provider.integrationType,
      integrationName: provider.integrationName,
      reason: 'permission_denied',
      requiredAction: 'ask_admin',
      scope: provider.scope,
      toolName,
      message,
    };
  }

  private connectPromptFromMcpPayload(
    payload: unknown,
    toolName: string,
    provider: McpProviderConfig,
  ): Record<string, unknown> | null {
    const unwrapped = this.unwrapMcpResult(payload);
    if (!unwrapped || typeof unwrapped !== 'object') {
      return this.connectPromptFromErrorMessage(
        this.providerErrorMessage(payload, provider),
        toolName,
        provider,
      );
    }

    const record = unwrapped as Record<string, unknown>;
    const data =
      record.data && typeof record.data === 'object'
        ? (record.data as Record<string, unknown>)
        : record;
    const code = this.safeString(data.code ?? record.code);
    const type = this.safeString(data.type ?? record.type);
    const reason = this.safeString(data.reason ?? record.reason);
    const requiredAction = this.safeString(data.requiredAction ?? record.requiredAction);
    const notConnected = data.notConnected === true || record.notConnected === true;
    const accessDenied = type === 'access_prompt' || reason === 'permission_denied';
    const reconnectRequired =
      code === 'MCP_RECONNECT_REQUIRED' ||
      reason === 'reconnect_required' ||
      requiredAction === 'reconnect';
    const projectRequired =
      code === 'MCP_PROJECT_REQUIRED' ||
      requiredAction === 'select_project' ||
      requiredAction === 'select_default_project' ||
      reason === 'default_project_required';
    if (
      code !== 'MCP_NOT_CONNECTED' &&
      code !== 'MCP_RECONNECT_REQUIRED' &&
      code !== 'MCP_PROJECT_REQUIRED' &&
      type !== 'connect_prompt' &&
      !notConnected &&
      !accessDenied &&
      !reconnectRequired &&
      !projectRequired
    ) {
      return this.connectPromptFromErrorMessage(
        this.safeString(data.message ?? record.message) ??
          this.providerErrorMessage(payload, provider),
        toolName,
        provider,
      );
    }

    if (accessDenied) {
      return {
        type: 'access_prompt',
        notConnected: false,
        integrationType: this.safeString(data.integrationType) ?? provider.integrationType,
        integrationName: this.safeString(data.integrationName) ?? provider.integrationName,
        reason: 'permission_denied',
        requiredAction: 'ask_admin',
        scope: this.safeString(data.scope) ?? provider.scope,
        toolName,
        message:
          this.safeString(data.message ?? record.message) ??
          `I can help with that, but you don't have access to ${provider.integrationName} yet. Ask an admin to enable it for this workspace.`,
      };
    }

    const resolvedReason = reconnectRequired
      ? 'reconnect_required'
      : projectRequired
        ? 'setup_required'
        : (reason ?? 'not_connected');
    const resolvedAction = reconnectRequired
      ? 'reconnect'
      : projectRequired
        ? 'select_project'
        : (requiredAction ?? 'connect');

    return {
      type: 'connect_prompt',
      notConnected: true,
      integrationType: this.safeString(data.integrationType) ?? provider.integrationType,
      integrationName: this.safeString(data.integrationName) ?? provider.integrationName,
      reason: resolvedReason,
      requiredAction: resolvedAction,
      scope: this.safeString(data.scope) ?? provider.scope,
      toolName,
      message:
        this.safeString(data.message ?? record.message) ??
        (reconnectRequired
          ? `I can help with that, but ${provider.integrationName} needs to be reconnected. Reconnect it and I'll continue.`
          : projectRequired
            ? `I can help with that, but I need a ${provider.integrationName} project selected first. Pick one and I'll continue.`
            : `I can help with that, but ${provider.integrationName} isn't connected yet. Connect it and I'll continue.`),
    };
  }

  private connectPromptFromErrorMessage(
    message: string | undefined,
    toolName: string,
    provider: McpProviderConfig,
  ): Record<string, unknown> | null {
    if (!message) return null;
    if (
      /access denied|do not have access|don't have access|permission_denied/i.test(message)
    ) {
      return this.accessPrompt(provider, message, toolName);
    }
    if (
      /reconnect posthog/i.test(message) ||
      (provider.integrationType === 'posthog' && /reconnect .* to finish setup/i.test(message))
    ) {
      return this.connectPrompt(provider, message, toolName, {
        reason: 'reconnect_required',
        requiredAction: 'reconnect',
      });
    }
    if (
      /select (a )?posthog project/i.test(message) ||
      /select a project from your connected posthog account/i.test(message)
    ) {
      return this.connectPrompt(provider, message, toolName, {
        reason: 'setup_required',
        requiredAction: 'select_project',
      });
    }
    if (/not connected|isn't connected|is not connected/i.test(message)) {
      return this.connectPrompt(provider, message, toolName);
    }
    return null;
  }

  private toolError(
    toolName: string,
    error: unknown,
    provider: McpProviderConfig,
    httpStatus?: number,
  ): Record<string, unknown> {
    const message = this.providerErrorMessage(error, provider);
    const connectPrompt = this.connectPromptFromErrorMessage(message, toolName, provider);
    if (connectPrompt) return connectPrompt;

    return buildToolErrorEnvelope({
      integrationType: provider.integrationType,
      integrationName: provider.integrationName,
      toolName,
      httpStatus,
      message,
    });
  }

  private providerErrorMessage(error: unknown, provider: McpProviderConfig): string {
    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>;
      const nested = record.error;
      if (
        nested &&
        typeof nested === 'object' &&
        typeof (nested as { message?: unknown }).message === 'string'
      ) {
        return (nested as { message: string }).message;
      }
      if (typeof record.message === 'string') return record.message;
      if (typeof record.data === 'object' && record.data) {
        const dataMessage = (record.data as { message?: unknown }).message;
        if (typeof dataMessage === 'string') return dataMessage;
      }
    }
    if (typeof error === 'string' && error.trim()) return error.trim();
    return `${provider.integrationName} returned an error while running this tool.`;
  }
}
