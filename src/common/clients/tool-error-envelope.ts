export interface ToolErrorEnvelopeInput {
  integrationType: string;
  integrationName: string;
  toolName: string;
  message: string;
  httpStatus?: number;
  retryable?: boolean;
}

/**
 * Shared `tool_error` envelope shape returned by tool `execute()` implementations
 * when a call to an external integration/provider fails. Used by both
 * McpToolBridgeClient (PostHog/Notion) and WebSearchClient (Tavily) — only the
 * envelope shape is shared; each client keeps its own logic for deriving
 * `message` from the underlying error.
 */
export function buildToolErrorEnvelope({
  integrationType,
  integrationName,
  toolName,
  message,
  httpStatus,
  retryable = true,
}: ToolErrorEnvelopeInput): Record<string, unknown> {
  return {
    type: 'tool_error',
    integrationType,
    integrationName,
    toolName,
    retryable,
    httpStatus,
    message,
  };
}
