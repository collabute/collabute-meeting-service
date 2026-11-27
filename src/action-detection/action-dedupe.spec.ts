import {
  type ActionFingerprint,
  dedupeActions,
  isDuplicateAction,
  isReplaceableAction,
  normalizeActionText,
} from './action-dedupe';

function print(overrides: Partial<ActionFingerprint>): ActionFingerprint {
  return { intent: 'COMMITMENT', title: '', quote: '', segmentId: null, ...overrides };
}

describe('action dedupe', () => {
  it('normalizes case, punctuation and whitespace', () => {
    expect(normalizeActionText('  Send the Transcript & model-details!! ')).toBe(
      'send the transcript model details',
    );
    expect(normalizeActionText(null)).toBe('');
  });

  it('matches the same intent with the same normalized title', () => {
    expect(
      isDuplicateAction(
        print({ title: 'Send transcript and regional model details', quote: 'a' }),
        print({ title: 'send transcript and regional model details.', quote: 'b' }),
      ),
    ).toBe(true);
    expect(
      isDuplicateAction(
        print({ title: 'Send transcript' }),
        print({ intent: 'FOLLOW_UP', title: 'Send transcript' }),
      ),
    ).toBe(false);
  });

  it('matches the same intent anchored to the same segment', () => {
    expect(
      isDuplicateAction(
        print({ title: 'One', segmentId: 'segment_1' }),
        print({ title: 'Two', segmentId: 'segment_1' }),
      ),
    ).toBe(true);
    expect(
      isDuplicateAction(
        print({ title: 'One', segmentId: 'segment_1' }),
        print({ intent: 'DECISION', title: 'Two', segmentId: 'segment_1' }),
      ),
    ).toBe(false);
  });

  it('matches a quote contained in another, but not a tiny one', () => {
    expect(
      isDuplicateAction(
        print({ title: 'One', quote: 'the regional model details' }),
        print({ intent: 'REFERENCE', title: 'Two', quote: 'I will send the Regional Model details, ok?' }),
      ),
    ).toBe(true);
    expect(
      isDuplicateAction(
        print({ title: 'One', quote: 'yes' }),
        print({ title: 'Two', quote: 'yes, I will send it' }),
      ),
    ).toBe(false);
  });

  it('drops batch duplicates and duplicates of existing rows, first one wins', () => {
    const items = [
      print({ title: 'Send deck' }),
      print({ title: 'Send deck!' }),
      print({ title: 'Book the venue' }),
      print({ title: 'Call Priya' }),
    ];
    const kept = dedupeActions(items, [print({ title: 'book the venue' })], (item) => item);
    expect(kept.map((item) => item.title)).toEqual(['Send deck', 'Call Priya']);
  });

  it('only replaces untouched pending rows that nothing holds', () => {
    const base = { id: 'a', status: 'PENDING', result: null, executedAt: null };
    expect(isReplaceableAction(base, new Set())).toBe(true);
    expect(isReplaceableAction(base, new Set(['a']))).toBe(false);
    expect(isReplaceableAction({ ...base, status: 'DISMISSED' }, new Set())).toBe(false);
    expect(isReplaceableAction({ ...base, result: { noteId: 'n' } }, new Set())).toBe(false);
    expect(isReplaceableAction({ ...base, executedAt: new Date() }, new Set())).toBe(false);
  });
});
