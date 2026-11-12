import { checkOutcome, knownFailureIn } from './replay-checks';
import type { ReplayOutcome } from './replay.types';

const outcome = (overrides: Partial<ReplayOutcome> = {}): ReplayOutcome => ({
  response: 'Here you go.',
  reasoning: '',
  toolCalls: [],
  toolArgs: [],
  resultTypes: [],
  cardTypes: [],
  steps: [],
  modelCalls: 1,
  modelCallKinds: ['answer'],
  logs: [],
  modelInput: '',
  timeline: [],
  durationMs: 10,
  ...overrides,
});

const failed = (checks: ReturnType<typeof checkOutcome>) =>
  checks.filter((check) => !check.passed).map((check) => check.label);

describe('checkOutcome', () => {
  it('passes a plain reply with no expectations', () => {
    expect(failed(checkOutcome({}, outcome()))).toEqual([]);
  });

  it('fails an empty reply and a stream error', () => {
    expect(failed(checkOutcome({}, outcome({ response: '  ', error: 'boom' })))).toEqual([
      'no stream error',
      'replied',
    ]);
  });

  it('checks required, any-of and forbidden tools', () => {
    const result = checkOutcome(
      {
        tools: ['createArtifact'],
        anyOfTools: ['searchMeetings', 'getRecentMeetings'],
        forbiddenTools: ['delegateToAgent'],
      },
      outcome({ toolCalls: ['getRecentMeetings', 'delegateToAgent'], toolArgs: ['{}', '{}'] }),
    );
    expect(failed(result)).toEqual(['called createArtifact', 'no forbidden tool']);
  });

  it('checks tool and model call budgets', () => {
    const result = checkOutcome(
      { noTools: true, maxToolCalls: 0, maxModelCalls: 1 },
      outcome({ toolCalls: ['search_tools'], toolArgs: ['{}'], modelCalls: 3 }),
    );
    expect(failed(result)).toEqual(['no tools', 'at most 0 tool calls', 'at most 1 model calls']);
  });

  it('flags a card the user did not ask for', () => {
    const result = checkOutcome(
      { forbiddenResultTypes: ['meetings', 'calendar_events'] },
      outcome({ resultTypes: ['meetings'] }),
    );
    expect(failed(result)).toEqual(['no unprompted card']);
  });

  it('tells a card that is shown from a result that is only sent', () => {
    // A meeting read as background is sent to the app but not shown.
    const background = outcome({ resultTypes: ['meeting_summary'], cardTypes: [] });
    expect(failed(checkOutcome({ forbiddenCards: ['meeting_summary'] }, background))).toEqual([]);
    expect(failed(checkOutcome({ requiredCards: ['meeting_summary'] }, background))).toEqual([
      'shows a meeting_summary card',
    ]);
    // The lookup itself still counts where the case forbids it.
    expect(failed(checkOutcome({ forbiddenResultTypes: ['meeting_summary'] }, background))).toEqual(
      ['no unprompted card'],
    );

    const shown = outcome({ resultTypes: ['meeting_summary'], cardTypes: ['meeting_summary'] });
    expect(failed(checkOutcome({ forbiddenCards: ['meeting_summary'] }, shown))).toEqual([
      'no card shown',
    ]);
    expect(failed(checkOutcome({ requiredCards: ['meeting_summary'] }, shown))).toEqual([]);
  });

  it('checks which requests went to the model', () => {
    const turn = outcome({
      modelCallKinds: ['answer', 'Extract durable memories from a report the assistant wrote'],
    });
    expect(
      failed(
        checkOutcome(
          {
            modelCallsInclude: [/^Extract durable memories from a report/],
            modelCallsExclude: [/^Extract durable memories from the conversation/],
          },
          turn,
        ),
      ),
    ).toEqual([]);
    expect(
      failed(
        checkOutcome({ modelCallsExclude: [/^Extract durable memories from a report/] }, turn),
      ),
    ).toEqual(['no model call matches /^Extract durable memories from a report/']);
  });

  it('caps the length of a reply', () => {
    const brief = outcome({ response: 'Two things need you today. '.repeat(12) });
    expect(failed(checkOutcome({ maxResponseChars: 160 }, brief))).toEqual([
      'reply of at most 160 characters',
    ]);
    expect(failed(checkOutcome({ maxResponseChars: 160 }, outcome({ response: 'Hey!' })))).toEqual(
      [],
    );
  });

  it('marks a known failure only in the routing mode it names', () => {
    expect(knownFailureIn({ knownFailure: 'fails everywhere' }, 'core')).toBe('fails everywhere');
    expect(knownFailureIn({ knownFailure: 'fails everywhere' }, 'intent')).toBe('fails everywhere');
    expect(knownFailureIn({ knownFailure: { intent: 'keyword trap' } }, 'intent')).toBe(
      'keyword trap',
    );
    expect(knownFailureIn({ knownFailure: { intent: 'keyword trap' } }, 'core')).toBeUndefined();
    expect(knownFailureIn({}, 'core')).toBeUndefined();
  });

  it('matches the arguments of the named tool only', () => {
    const expectation = {
      toolArgsMatch: [{ tool: 'prepareCreateCalendarEvent', matches: /Asia\/Dubai/ }],
    };
    const calls = ['getCalendarEventsForDate', 'prepareCreateCalendarEvent'];
    expect(
      failed(
        checkOutcome(
          expectation,
          outcome({
            toolCalls: calls,
            toolArgs: ['{"timeZone":"Asia/Dubai"}', '{"timeZone":"UTC"}'],
          }),
        ),
      ),
    ).toHaveLength(1);
    expect(
      failed(
        checkOutcome(
          expectation,
          outcome({ toolCalls: calls, toolArgs: ['{}', '{"timeZone":"Asia/Dubai"}'] }),
        ),
      ),
    ).toEqual([]);
  });

  it('checks the message as the model received it', () => {
    const received = outcome({ modelInput: '[redacted tool invocation] fails.' });
    const expectation = {
      modelInputMatches: [/which function fails/],
      modelInputNotMatches: [/\[redacted/],
    };

    expect(failed(checkOutcome(expectation, received))).toHaveLength(2);
    expect(
      failed(
        checkOutcome(
          expectation,
          outcome({ modelInput: 'Run the API tests and tell me which function fails.' }),
        ),
      ),
    ).toEqual([]);
  });

  it('flags arguments a tool must not be called with', () => {
    const expectation = {
      toolArgsNotMatch: [{ tool: 'delegateToAgent', matches: /"mode":"computer"/ }],
    };

    expect(
      failed(
        checkOutcome(
          expectation,
          outcome({ toolCalls: ['delegateToAgent'], toolArgs: ['{"mode":"computer"}'] }),
        ),
      ),
    ).toHaveLength(1);
    expect(
      failed(
        checkOutcome(
          expectation,
          outcome({
            toolCalls: ['checkAgentJob', 'delegateToAgent'],
            toolArgs: ['{"mode":"computer"}', '{"mode":"code"}'],
          }),
        ),
      ),
    ).toEqual([]);
  });

  it('judges the script of the reply, ignoring links', () => {
    const persian =
      'PDF تصمیم‌های مهم جلسه آماده است: [دریافت فایل](artifact://art_some_long_identifier)';
    expect(failed(checkOutcome({ script: 'arabic' }, outcome({ response: persian })))).toEqual([]);
    expect(
      failed(checkOutcome({ script: 'arabic' }, outcome({ response: 'בדקתי את שני הדברים' }))),
    ).toEqual(['reply is in arabic script']);
    expect(failed(checkOutcome({ script: 'latin' }, outcome({ response: persian })))).toEqual([
      'reply is in latin script',
    ]);
  });
});
