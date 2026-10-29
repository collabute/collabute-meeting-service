import { withRollingCacheBreakpoint } from './openrouter-provider';
import { confirmationQuestion } from './tool-completion';

const mark = { openrouter: { cacheControl: { type: 'ephemeral' } } };

describe('withRollingCacheBreakpoint', () => {
  it('keeps the system mark and moves the other one to the newest message', () => {
    const step1 = withRollingCacheBreakpoint([
      { role: 'system', content: 'rules', providerOptions: mark },
      { role: 'user', content: 'send Ali hi on Telegram' },
      { role: 'assistant', content: 'open' },
      { role: 'tool', content: 'snapshot 1' },
    ]);
    expect(step1[0].providerOptions).toEqual(mark);
    expect(step1[1].providerOptions).toBeUndefined();
    expect(step1[3].providerOptions).toEqual(mark);

    // The SDK carries the override into the next step and appends to it.
    const step2 = withRollingCacheBreakpoint([
      ...step1,
      { role: 'assistant', content: 'click' },
      { role: 'tool', content: 'snapshot 2' },
    ]);
    const marked = step2.filter((m) => m.providerOptions?.openrouter);
    expect(marked.map((m) => m.content)).toEqual(['rules', 'snapshot 2']);
  });

  it('leaves other provider options alone', () => {
    const [, last] = withRollingCacheBreakpoint([
      { role: 'system', content: 'rules' },
      {
        role: 'user',
        content: 'hi',
        providerOptions: { openrouter: { reasoning: 'x' }, other: 1 },
      },
    ]);
    expect(last.providerOptions).toEqual({
      other: 1,
      openrouter: { reasoning: 'x', cacheControl: { type: 'ephemeral' } },
    });
  });
});

describe('confirmationQuestion', () => {
  it("asks the fixed question when the run stopped at a click waiting for the user's OK", () => {
    expect(
      confirmationQuestion([
        { name: 'browserFill', result: { type: 'browser_fill' } },
        {
          name: 'browserClick',
          result: {
            type: 'chrome_click',
            requiresConfirmation: true,
            site: 'web.telegram.org',
            untrustedPageContent: { label: 'Send  Message', url: 'https://web.telegram.org/a/' },
          },
        },
      ]),
    ).toBe('Press "Send Message" on web.telegram.org?');
  });

  it('is null for anything else', () => {
    expect(
      confirmationQuestion([{ name: 'browserClick', result: { type: 'browser_click' } }]),
    ).toBeNull();
    expect(confirmationQuestion([])).toBeNull();
  });
});
