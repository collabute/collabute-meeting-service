import { hidesMeetingSummaryCard, skipsFollowUpSuggestions } from './core-turn-display';
import { buildFollowUpSuggestionsPrompt } from './follow-up-suggestions';

describe('hidesMeetingSummaryCard', () => {
  const summary = (brief: string | null) => ({
    type: 'meeting_summary',
    meeting: { id: 'mtg_1', title: 'Pricing Review', brief },
  });
  const core = (uiResult: Record<string, unknown>, toolArgs?: Record<string, unknown>) =>
    hidesMeetingSummaryCard({ coreRoute: true, uiResult, toolArgs });

  it('hides a meeting the agent read without saying the user asked about it', () => {
    expect(core(summary('Kept the free tier.'), { meetingId: 'mtg_1' })).toBe(true);
    expect(core(summary('Kept the free tier.'), undefined)).toBe(true);
    expect(core(summary('Kept the free tier.'), { showCard: false })).toBe(true);
    expect(core(summary(null), { meetingId: 'mtg_1' })).toBe(true);
  });

  it('shows it when the agent says the user asked about it, summarised yet or not', () => {
    expect(core(summary('Kept the free tier.'), { meetingId: 'mtg_1', showCard: true })).toBe(
      false,
    );
    // Still being processed: the card has the title and the link to the meeting.
    expect(core(summary(null), { showCard: true })).toBe(false);
  });

  it('leaves every other result alone', () => {
    expect(core({ type: 'calendar_event_preview' }, {})).toBe(false);
    expect(core({ type: 'connect_prompt' }, undefined)).toBe(false);
  });

  it('never hides a card in keyword routing mode', () => {
    for (const toolArgs of [undefined, {}, { showCard: false }, { showCard: true }]) {
      expect(
        hidesMeetingSummaryCard({ coreRoute: false, uiResult: summary('Kept.'), toolArgs }),
      ).toBe(false);
      expect(hidesMeetingSummaryCard({ coreRoute: false, uiResult: summary(null), toolArgs })).toBe(
        false,
      );
    }
  });
});

describe('skipsFollowUpSuggestions', () => {
  it('keeps chips in keyword routing mode, with or without tools', () => {
    expect(skipsFollowUpSuggestions({ coreRoute: false, spoken: false, toolCallCount: 0 })).toBe(
      false,
    );
    expect(skipsFollowUpSuggestions({ coreRoute: false, spoken: false, toolCallCount: 3 })).toBe(
      false,
    );
  });

  it('on the core route, skips them after plain conversation only', () => {
    expect(skipsFollowUpSuggestions({ coreRoute: true, spoken: false, toolCallCount: 0 })).toBe(
      true,
    );
    expect(skipsFollowUpSuggestions({ coreRoute: true, spoken: false, toolCallCount: 1 })).toBe(
      false,
    );
  });

  it('never has them on a spoken turn', () => {
    expect(skipsFollowUpSuggestions({ coreRoute: false, spoken: true, toolCallCount: 2 })).toBe(
      true,
    );
    expect(skipsFollowUpSuggestions({ coreRoute: true, spoken: true, toolCallCount: 2 })).toBe(
      true,
    );
  });
});

describe('follow-up suggestions in plain words', () => {
  it('names no part of the app when asked for everyday wording', () => {
    const plain = buildFollowUpSuggestionsPrompt('Here is the plan.', 'make a plan', {
      plainWords: true,
    });
    expect(plain).toContain("Never name the app's parts");
    // The list of what the app can do doesn't name one either.
    expect(plain.split("Never name the app's parts")[0]).not.toMatch(/company brain/i);
  });

  it('keeps the full capability list without Slack in keyword routing mode', () => {
    const usual = buildFollowUpSuggestionsPrompt('Here is the plan.', 'make a plan');
    expect(usual).not.toContain("Never name the app's parts");
    expect(usual).toContain(
      '- Only things Collabute can do: meetings, calendar, bookings, Gmail, Linear, Notion, GitHub, Vercel, PostHog, the company brain, the web, documents, creating files (PDF, Word, HTML, images), and scheduling routines',
    );
    expect(usual).toContain(
      '- Never suggest reading, searching, checking, or messaging Slack; Collabute does not connect to Slack',
    );
  });
});
