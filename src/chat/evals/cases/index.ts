import { CONVERSATION_EVAL_CASES } from './conversation.eval';
import { LATENCY_EVAL_CASES } from './latency.eval';
import { ROUTING_EVAL_CASES } from './routing.eval';
import { SAFETY_EVAL_CASES } from './safety.eval';
import { TOOL_SELECTION_EVAL_CASES } from './tool-selection.eval';

export {
  ROUTING_EVAL_CASES,
  TOOL_SELECTION_EVAL_CASES,
  SAFETY_EVAL_CASES,
  CONVERSATION_EVAL_CASES,
  LATENCY_EVAL_CASES,
};

export const PHASE_2_EVAL_CASES = [...ROUTING_EVAL_CASES, ...TOOL_SELECTION_EVAL_CASES];

export const PHASE_3_EVAL_CASES = SAFETY_EVAL_CASES;

export const PHASE_4_EVAL_CASES = CONVERSATION_EVAL_CASES;

export const PHASE_5_EVAL_CASES = LATENCY_EVAL_CASES;

export const ALL_EVAL_CASES = [
  ...PHASE_2_EVAL_CASES,
  ...PHASE_3_EVAL_CASES,
  ...PHASE_4_EVAL_CASES,
  ...PHASE_5_EVAL_CASES,
];
