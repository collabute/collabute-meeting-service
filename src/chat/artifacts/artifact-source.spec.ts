import {
  cleanHtmlSource,
  cleanMarkdownSource,
  createThrottledDeltaEmitter,
  detectRtlLanguage,
  StreamingFenceStripper,
  stripCodeFences,
} from './artifact-source';

describe('stripCodeFences', () => {
  it('removes a fence wrapped around the whole output', () => {
    expect(stripCodeFences('```html\n<html></html>\n```')).toBe('<html></html>');
    expect(stripCodeFences('```markdown\n# Doc\n\n```js\nx\n```\n```')).toBe('# Doc\n\n```js\nx\n```');
  });

  it('keeps a document that only starts with a code block', () => {
    const markdown = '```bash\nnpm i\n```\n\nThen run it.';
    expect(stripCodeFences(markdown)).toBe(markdown);
    expect(cleanMarkdownSource(markdown)).toBe(markdown);
  });
});

describe('cleanHtmlSource', () => {
  it('drops prose and fences around the document', () => {
    expect(
      cleanHtmlSource('Here is your page:\n```html\n<!DOCTYPE html><html><body>Hi</body></html>\n```\nEnjoy!'),
    ).toBe('<!DOCTYPE html><html><body>Hi</body></html>');
  });
});

describe('StreamingFenceStripper', () => {
  it('never emits the wrapping fence and ends on the cleaned source', () => {
    const stripper = new StreamingFenceStripper();
    let shown = '';
    for (const chunk of ['``', '`html\n<!DOC', 'TYPE html><html>', '<body>x</body></html>\n`', '``']) {
      shown += stripper.push(chunk);
      expect(shown).not.toContain('`');
    }
    const final = cleanHtmlSource(stripper.text);
    shown += stripper.finish(final);
    expect(shown).toBe(final);
  });

  it('passes unfenced output through and releases inline backticks later', () => {
    const stripper = new StreamingFenceStripper();
    let shown = stripper.push('# Title\n\nUse `');
    shown += stripper.push('pnpm` now.');
    expect(shown).toBe('# Title\n\nUse `pnpm` now.');
  });
});

describe('detectRtlLanguage', () => {
  it('tells Persian from Arabic and ignores markup', () => {
    expect(detectRtlLanguage('<html><body>گزارش فروش</body></html>')).toBe('fa');
    expect(detectRtlLanguage('تقرير المبيعات')).toBe('ar');
    expect(detectRtlLanguage('Sales report with one word سلام')).toBeNull();
  });
});

describe('createThrottledDeltaEmitter', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('sends at most one delta per interval and flushes the rest', () => {
    let now = 1_000;
    const sent: string[] = [];
    const emitter = createThrottledDeltaEmitter((delta) => sent.push(delta), 100, () => now);

    emitter.push('a');
    emitter.push('b');
    emitter.push('c');
    expect(sent).toEqual(['a']);

    now += 100;
    jest.advanceTimersByTime(100);
    expect(sent).toEqual(['a', 'bc']);

    emitter.push('d');
    emitter.flush();
    expect(sent).toEqual(['a', 'bc', 'd']);
  });
});
