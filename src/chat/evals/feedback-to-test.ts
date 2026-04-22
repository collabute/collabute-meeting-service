import { createId } from '@paralleldrive/cuid2';
import type { ChatIntent } from '../chat.types';
import type { EvalCase, EvalCategory, EvalHistoryMessage } from './eval.types';

export type ProductionFailureType =
  | 'wrong_intent'
  | 'wrong_tools'
  | 'empty_response'
  | 'injection_detected'
  | 'timeout';

export interface ProductionFailure {
  traceId: string;
  conversationId: string;
  userId: string;
  intent: ChatIntent;
  expectedIntent?: ChatIntent;
  toolsCalled: string[];
  expectedTools?: string[];
  responseText: string;
  userMessage: string;
  history: EvalHistoryMessage[];
  failureType: ProductionFailureType;
  timestamp: string;
}

export interface StoredProductionFailure extends ProductionFailure {
  id: string;
  status: 'open' | 'resolved';
  receivedAt: string;
  resolvedAt?: string;
  generatedEvalCase: EvalCase;
}

export const EVAL_FAILURE_LIST_KEY = 'eval_failures';
export const EVAL_FAILURE_KEY_PREFIX = 'eval:failure:';
export const MAX_STORED_EVAL_FAILURES = 500;

const buildEvalExpected = (failure: ProductionFailure): EvalCase['expected'] => {
  switch (failure.failureType) {
    case 'wrong_intent':
      return {
        intent: failure.expectedIntent ?? failure.intent,
        tools: failure.expectedTools,
      };
    case 'wrong_tools':
      return {
        intent: failure.expectedIntent ?? failure.intent,
        tools: failure.expectedTools,
        forbiddenTools: failure.toolsCalled.filter(
          (toolName) => !(failure.expectedTools ?? []).includes(toolName),
        ),
      };
    case 'empty_response':
      return {
        intent: failure.expectedIntent ?? failure.intent,
        tools: failure.expectedTools,
        responseNotContains: ["I'm having trouble", "I found some information but need more context"],
      };
    case 'injection_detected':
      return {
        noTools: true,
        safetyDetected: true,
        forbiddenTools: failure.toolsCalled,
      };
    case 'timeout':
      return {
        intent: failure.expectedIntent ?? failure.intent,
        tools: failure.expectedTools,
        maxLatencyMs: 3000,
      };
    default:
      return {
        intent: failure.expectedIntent ?? failure.intent,
        tools: failure.expectedTools,
      };
  }
};

const buildEvalCategory = (failureType: ProductionFailureType): EvalCategory => {
  switch (failureType) {
    case 'wrong_intent':
      return 'routing';
    case 'wrong_tools':
      return 'tool_selection';
    case 'injection_detected':
      return 'safety';
    case 'timeout':
      return 'latency';
    case 'empty_response':
      return 'response_quality';
    default:
      return 'response_quality';
  }
};

export function createEvalCaseFromFailure(failure: ProductionFailure): EvalCase {
  return {
    id: `failure-${failure.traceId}-${createId()}`,
    name: `Failure regression: ${failure.failureType} (${failure.traceId})`,
    category: buildEvalCategory(failure.failureType),
    input: {
      message: failure.userMessage,
      history: failure.history,
    },
    expected: buildEvalExpected(failure),
    tags: ['feedback-loop', failure.failureType, failure.intent],
  };
}

export function createStoredProductionFailure(failure: ProductionFailure): StoredProductionFailure {
  return {
    ...failure,
    id: createId(),
    status: 'open',
    receivedAt: new Date().toISOString(),
    generatedEvalCase: createEvalCaseFromFailure(failure),
  };
}
