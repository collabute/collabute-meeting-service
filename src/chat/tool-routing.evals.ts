import type { ChatIntent } from './chat.types';
import { ROUTING_EVAL_CASES } from './evals/cases';

export interface ToolRoutingEvalCase {
  name: string;
  message: string;
  intent: ChatIntent;
  expectedTools: string[];
  notes?: string;
}

export const TOOL_ROUTING_EVALS: ToolRoutingEvalCase[] = ROUTING_EVAL_CASES.filter(
  (evalCase) => typeof evalCase.expected.intent === 'string',
).map((evalCase) => ({
  name: evalCase.name,
  message: evalCase.input.message,
  intent: evalCase.expected.intent as ChatIntent,
  expectedTools: evalCase.expected.tools ?? [],
}));
