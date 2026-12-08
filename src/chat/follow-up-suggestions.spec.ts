import {
  FOLLOW_UP_SUGGESTION_MAX_CHARS,
  generateFollowUpSuggestions,
  isSubstantiveFollowUpSource,
  normalizeFollowUpSuggestions,
} from './follow-up-suggestions';

describe('normalizeFollowUpSuggestions', () => {
  it('clamps count and length', () => {
    expect(
      normalizeFollowUpSuggestions({
        suggestions: [
          '  Draft a Linear ticket for the billing gap  ',
          `${'a'.repeat(FOLLOW_UP_SUGGESTION_MAX_CHARS + 12)}`,
          'Show the latest Vercel deploy',
          'This fourth item is dropped',
        ],
      })
    ).toEqual([
      'Draft a Linear ticket for the billing gap',
      'a'.repeat(FOLLOW_UP_SUGGESTION_MAX_CHARS),
      'Show the latest Vercel deploy',
    ]);
  });

  it('returns empty when there are fewer than two usable items', () => {
    expect(normalizeFollowUpSuggestions({ suggestions: ['Only one'] })).toEqual(
      [],
    );
    expect(normalizeFollowUpSuggestions({ suggestions: [] })).toEqual([]);
    expect(normalizeFollowUpSuggestions(null)).toEqual([]);
  });

  it('drops blanks and duplicates', () => {
    expect(
      normalizeFollowUpSuggestions({
        suggestions: ['Summarize Linear', 'summarize linear', '   ', 'Open the meeting notes'],
      }),
    ).toEqual(['Summarize Linear', 'Open the meeting notes']);
  });
});

describe('generateFollowUpSuggestions', () => {
  it('does not emit suggestions when the assistant reply is empty', async () => {
    await expect(
      generateFollowUpSuggestions({
        assistantReply: '   ',
        model: {} as never,
      }),
    ).resolves.toEqual([]);
  });

  it('does not emit suggestions when generation fails or times out', async () => {
    const onError = jest.fn();

    await expect(
      generateFollowUpSuggestions({
        assistantReply:
          'Here is the detailed recap with the decisions, owners, deadlines, and unresolved questions from the meeting.',
        model: {} as never,
        abortSignal: AbortSignal.abort(),
        onError,
      }),
    ).resolves.toEqual([]);

    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('isSubstantiveFollowUpSource', () => {
  it('skips acknowledgements and keeps useful answers', () => {
    expect(isSubstantiveFollowUpSource('Thanks!')).toBe(false);
    expect(
      isSubstantiveFollowUpSource(
        'The release failed because the signing certificate expired, so renewing it should unblock the next deployment.',
      ),
    ).toBe(true);
  });
});

describe('Slack follow-ups', () => {
  it('drops all Slack chips because Collabute does not connect to Slack', () => {
    expect(
      normalizeFollowUpSuggestions({
        suggestions: [
          'Check Slack for decisions this week',
          'Summarize #launch on Slack',
          'Send the recap to #launch on Slack',
          'What did we decide in standup?',
          'Draft a Linear issue for the blocker',
        ],
      }),
    ).toEqual(['What did we decide in standup?', 'Draft a Linear issue for the blocker']);
  });
});
