/** One tool call Flow made during a chat turn, kept for traces and fallbacks. */
export interface ToolCallData {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  result?: Record<string, unknown>;
  duration?: number;
  success: boolean;
}
