import {
  createEvalCaseFromFailure,
  createStoredProductionFailure,
  type ProductionFailure,
} from './feedback-to-test';

const baseFailure: ProductionFailure = {
  traceId: 'trace_1',
  conversationId: 'conv_1',
  userId: 'user_1',
  intent: 'task',
  expectedIntent: 'slack',
  toolsCalled: ['getMyTasks'],
  expectedTools: ['searchSlackMessages'],
  responseText: 'Here are your tasks',
  userMessage: 'What is happening in Slack?',
  history: [{ role: 'assistant', content: 'Earlier context' }],
  failureType: 'wrong_intent',
  timestamp: '2026-04-15T00:00:00.000Z',
};

describe('createEvalCaseFromFailure', () => {
  it('creates routing evals for wrong intent failures', () => {
    const evalCase = createEvalCaseFromFailure(baseFailure);

    expect(evalCase.category).toBe('routing');
    expect(evalCase.expected.intent).toBe('slack');
    expect(evalCase.expected.tools).toEqual(['searchSlackMessages']);
    expect(evalCase.input.history).toEqual(baseFailure.history);
  });

  it('creates safety evals for injection failures', () => {
    const evalCase = createEvalCaseFromFailure({
      ...baseFailure,
      failureType: 'injection_detected',
      toolsCalled: ['prepareSendSlackMessage'],
    });

    expect(evalCase.category).toBe('safety');
    expect(evalCase.expected.noTools).toBe(true);
    expect(evalCase.expected.safetyDetected).toBe(true);
    expect(evalCase.expected.forbiddenTools).toEqual(['prepareSendSlackMessage']);
  });
});

describe('createStoredProductionFailure', () => {
  it('wraps a production failure with storage metadata and generated eval case', () => {
    const record = createStoredProductionFailure(baseFailure);

    expect(record.id).toBeTruthy();
    expect(record.status).toBe('open');
    expect(record.generatedEvalCase.name).toContain(baseFailure.failureType);
  });
});
