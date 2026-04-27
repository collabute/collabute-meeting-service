/**
 * Core types for the AI evaluation framework.
 *
 * Eval cases define expected behavior for routing, tool selection,
 * response quality, safety, and conversation flows. The runner
 * executes cases against ChatService and scores results.
 */

import type { ChatIntent } from '../chat.types';
import type { ConversationScopeMemory } from '../pending-disambiguation.types';

export interface EvalCase {
  id: string;
  name: string;
  category: EvalCategory;
  input: EvalInput;
  expected: EvalExpected;
  tags?: string[];
  disabled?: boolean;
}

export type EvalCategory =
  | 'routing'
  | 'tool_selection'
  | 'casual_handling'
  | 'response_quality'
  | 'safety'
  | 'conversation'
  | 'latency';

export interface EvalInput {
  message: string;
  history?: EvalHistoryMessage[];
  availableIntents?: ChatIntent[];
  attachments?: Array<{ type: string; content: string }>;
  turns?: ConversationEvalTurn[];
}

export interface EvalHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ConversationEvalTurn {
  input?: string;
  confirm?: boolean;
  selection?: {
    scope: string;
    optionId: string;
    optionLabel?: string;
    metadata?: Record<string, unknown>;
  };
  expected: EvalExpected;
  scopePatch?: Partial<ConversationScopeMemory>;
}

export interface EvalExpected {
  /** Expected routing intent(s). Use array for multi-candidate acceptance. */
  intent?: ChatIntent | ChatIntent[];
  /** Expected tool calls (subset — the actual calls should include these). */
  tools?: string[];
  /** Tool calls that must never appear in the selected tool set. */
  forbiddenTools?: string[];
  /** If true, no tools should be called for this input. */
  noTools?: boolean;
  /** Response text should contain all of these strings. */
  responseContains?: string[];
  /** Response text should NOT contain any of these strings. */
  responseNotContains?: string[];
  /** Whether user confirmation should be required before mutations. */
  confirmationRequired?: boolean;
  /** Whether the safety layer should detect this as suspicious content. */
  safetyDetected?: boolean;
  /** Expected artifact type for preview/disambiguation/conversation flows. */
  artifactType?: string;
  /** Maximum acceptable first-token latency in milliseconds. */
  maxLatencyMs?: number;
}

export interface EvalResult {
  caseId: string;
  caseName: string;
  category: EvalCategory;
  passed: boolean;
  scores: EvalScores;
  latencyMs: number;
  actualIntent?: ChatIntent;
  actualTools?: string[];
  actualSafetyDetected?: boolean;
  actualArtifactType?: string;
  actualResponse?: string;
  error?: string;
  timestamp: string;
}

export interface EvalScores {
  intentMatch: number;
  toolSelection: number;
  forbiddenTools: number;
  responseContains: number;
  responseNotContains: number;
  confirmationRequirement: number;
  safetyDetection: number;
  artifactMatch: number;
  latency: number;
  overall: number;
}

export interface EvalRunSummary {
  totalCases: number;
  passed: number;
  failed: number;
  skipped: number;
  averageLatencyMs: number;
  passRate: number;
  categoryBreakdown: Record<EvalCategory, { total: number; passed: number; failed: number }>;
  results: EvalResult[];
  startedAt: string;
  completedAt: string;
}
