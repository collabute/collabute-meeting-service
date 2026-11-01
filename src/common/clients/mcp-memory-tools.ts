/**
 * What Flow remembers about the user: the gateway's `memory.list`,
 * `memory.read`, `memory.write` and `memory.delete` MCP tools. The gateway only
 * lists them once its Postgres memory store is on, so Flow exposes the ones a
 * tools/list returned for the user.
 *
 * Flow tool names cannot contain dots: `memory.read` becomes `memory_read`.
 * Writes run directly (no prepare + confirm): they only change the user's own
 * memories, never anyone else's data. ChatService still holds them back on
 * turns that read outside content, and in unattended runs: see
 * chat/memory-write-guard.ts.
 */

export const MEMORY_READ_SCOPE = 'memory:read';
/** Not a default agent scope on the gateway: it must be requested explicitly. */
export const MEMORY_WRITE_SCOPE = 'memory:write';

export interface FlowMemoryTool {
  mcpName: string;
  toolName: string;
  write: boolean;
}

export const FLOW_MEMORY_TOOLS: readonly FlowMemoryTool[] = [
  { mcpName: 'memory.list', toolName: 'memory_list', write: false },
  { mcpName: 'memory.read', toolName: 'memory_read', write: false },
  { mcpName: 'memory.write', toolName: 'memory_write', write: true },
  { mcpName: 'memory.delete', toolName: 'memory_delete', write: true },
];

export const FLOW_MEMORY_LIST_TOOL_NAME = 'memory_list';
export const FLOW_MEMORY_READ_TOOL_NAME = 'memory_read';

export const FLOW_MEMORY_TOOL_NAMES: readonly string[] = FLOW_MEMORY_TOOLS.map(
  (tool) => tool.toolName,
);

/** Flow names of the tools that change the user's memories. */
export const FLOW_MEMORY_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(
  FLOW_MEMORY_TOOLS.filter((tool) => tool.write).map((tool) => tool.toolName),
);

export function flowMemoryToolForMcpName(mcpName: string): FlowMemoryTool | undefined {
  return FLOW_MEMORY_TOOLS.find((tool) => tool.mcpName === mcpName);
}

export function isFlowMemoryToolName(toolName: string): boolean {
  return FLOW_MEMORY_TOOL_NAMES.includes(toolName);
}

/** Gateway descriptions name the tools with dots; point the model at Flow's names. */
export function withFlowMemoryToolNames(text: string): string {
  return text.replace(/\bmemory\.(list|read|write|delete)\b/g, 'memory_$1');
}
