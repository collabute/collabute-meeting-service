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

  it('matches the same intent on the same segment only when the titles overlap', () => {
    expect(
      isDuplicateAction(
        print({ title: 'Tell Priya about pricing tiers', segmentId: 'segment_1' }),
        print({ title: 'Tell Priya about the pricing tiers', segmentId: 'segment_1' }),
      ),
    ).toBe(true);
    // Two promises in one utterance: same segment, different tasks.
    expect(
      isDuplicateAction(
        print({ title: 'Send the deck', segmentId: 'segment_1' }),
        print({ title: 'Send the report', segmentId: 'segment_1' }),
      ),
    ).toBe(false);
    expect(
      isDuplicateAction(
        print({ title: 'Tell Priya about pricing tiers', segmentId: 'segment_1' }),
        print({ title: 'Tell Priya about pricing tiers!', segmentId: 'segment_2', intent: 'DECISION' }),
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

  it('only replaces untouched pending rows a transcript pass wrote', () => {
    const at = new Date('2026-11-27T10:00:00.000Z');
    const base = {
      status: 'PENDING',
      result: null,
      executedAt: null,
      overviewRef: 'commitment',
      createdAt: at,
      updatedAt: new Date(at),
    };
    expect(isReplaceableAction(base)).toBe(true);
    // Made from a selection.
    expect(isReplaceableAction({ ...base, overviewRef: null })).toBe(false);
    // Touched since it was written, e.g. handed to Flow.
    expect(
      isReplaceableAction({ ...base, updatedAt: new Date('2026-11-27T10:05:00.000Z') }),
    ).toBe(false);
    expect(isReplaceableAction({ ...base, status: 'DISMISSED' })).toBe(false);
    expect(isReplaceableAction({ ...base, result: { noteId: 'n' } })).toBe(false);
    expect(isReplaceableAction({ ...base, executedAt: new Date() })).toBe(false);
  });
});
