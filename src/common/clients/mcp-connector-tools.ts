/**
 * Remote MCP connectors: per-user connections (made on the gateway) to a
 * vendor's official MCP server. The gateway lists the connected user's tools
 * as `<provider>.<tool>`; Flow exposes each one as its own tool.
 *
 * Flow tool names cannot contain dots, so:
 * - a read-only tool (`readOnlyHint: true`) becomes `linear_<tool>`;
 * - every other tool becomes `prepare_linear_<tool>`, which only stores a
 *   pending action. The call runs after the user confirms (confirmAction),
 *   like every other `prepare*` tool.
 */

export interface McpConnectorProvider {
  /** Gateway namespace and Flow tool prefix, e.g. `linear`. */
  id: string;
  displayName: string;
  /** Agent token scope for read-only tools. */
  readScope: string;
  /** Agent token scope for every other tool; minted only for confirmed calls. */
  writeScope: string;
}

/**
 * Connector providers whose tools Flow loads from the gateway. Adding a
 * provider (e.g. Slack once it moves to Slack's MCP server) is one entry here,
 * plus its scopes in the gateway's AGENT_TOKEN_SCOPES.
 */
export const MCP_CONNECTOR_PROVIDERS: readonly McpConnectorProvider[] = [
  { id: 'linear', displayName: 'Linear', readScope: 'linear:read', writeScope: 'linear:write' },
];

/**
 * The gateway's own tools in a connector namespace: they read the org-level
 * Linear sync cache, not the user's connection, so Flow never exposes them.
 * tools/list carries no marker that tells the two apart.
 */
const GATEWAY_NATIVE_TOOL_NAMES = new Set(['linear.search_tasks', 'linear.get_task']);

export const CONNECTOR_WRITE_TOOL_PREFIX = 'prepare_';

/** Where users connect these providers, for "not connected" replies. */
export const CONNECTORS_SETTINGS_LOCATION = 'Settings › Connectors';

const MAX_TOOL_NAME_LENGTH = 64;

/** The provider that owns a gateway MCP tool name (`linear.create_issue`), if any. */
export function connectorProviderForMcpName(mcpName: string): McpConnectorProvider | undefined {
  if (GATEWAY_NATIVE_TOOL_NAMES.has(mcpName)) return undefined;
  return MCP_CONNECTOR_PROVIDERS.find((provider) => mcpName.startsWith(`${provider.id}.`));
}

/**
 * `linear.list_issues` → `linear_list_issues`; writes get the `prepare_` prefix.
 * Different remote names can map to the same Flow name (`a.b` vs `a_b`, or
 * after the 64-character cut); the tool listing keeps the first and logs both.
 */
export function connectorFlowToolName(mcpName: string, readOnly: boolean): string {
  const base = mcpName.replace(/[^a-zA-Z0-9_]/g, '_');
  return `${readOnly ? '' : CONNECTOR_WRITE_TOOL_PREFIX}${base}`.slice(0, MAX_TOOL_NAME_LENGTH);
}

/** The provider that owns a Flow tool name (`linear_x` or `prepare_linear_x`), if any. */
export function connectorProviderForToolName(toolName: string): McpConnectorProvider | undefined {
  const base = toolName.startsWith(CONNECTOR_WRITE_TOOL_PREFIX)
    ? toolName.slice(CONNECTOR_WRITE_TOOL_PREFIX.length)
    : toolName;
  return MCP_CONNECTOR_PROVIDERS.find((provider) => base.startsWith(`${provider.id}_`));
}

export function isConnectorToolName(toolName: string): boolean {
  return connectorProviderForToolName(toolName) !== undefined;
}

/** True for connector tools that change something upstream and need confirmation. */
export function isConnectorWriteToolName(toolName: string): boolean {
  return toolName.startsWith(CONNECTOR_WRITE_TOOL_PREFIX) && isConnectorToolName(toolName);
}

/**
 * Optional argument Flow adds to a connector's create-issue tool: the meeting
 * action item the issue files. Flow keeps it and strips it from the call, so
 * the confirmed create can mark the action item done.
 */
export const MEETING_ACTION_ID_ARG = 'meetingActionId';

const MEETING_ACTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** True for connector writes that file an issue (`linear.create_issue`). */
export function isConnectorCreateIssueTool(mcpName: string): boolean {
  return mcpName.endsWith('.create_issue');
}

/** The action item id the model passed, if it looks like one. */
export function parseMeetingActionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return MEETING_ACTION_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}
