import { stopAfterStepBudget } from './vercel-ai.service';

const step = (...toolNames: string[]) => ({
  toolCalls: toolNames.map((toolName) => ({ toolName })),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (stop: ReturnType<typeof stopAfterStepBudget>, steps: any[]) => stop({ steps });

describe('stopAfterStepBudget', () => {
  const stop = stopAfterStepBudget(2, {
    maxSteps: 30,
    toolNames: new Set(['browserSnapshot', 'browserClick']),
  });

  it('stops at the routed budget when no browser tool ran', () => {
    expect(run(stop, [step('search_tools')])).toBe(false);
    expect(run(stop, [step('search_tools'), step('getProductInsights')])).toBe(true);
  });

  it('keeps going on a page until the browser budget', () => {
    const page = [step('search_tools'), step('browserSnapshot'), step('browserClick')];
    expect(run(stop, page)).toBe(false);
    expect(
      run(
        stop,
        Array.from({ length: 29 }, () => step('browserSnapshot')),
      ),
    ).toBe(false);
    expect(
      run(
        stop,
        Array.from({ length: 30 }, () => step('browserSnapshot')),
      ),
    ).toBe(true);
  });
});
