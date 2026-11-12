// The same stand-ins chat.routing.spec.ts uses, so loading the service needs no database.
jest.mock('../ai', () => ({
  VercelAiService: class {},
  PosthogAnalyticsService: class {},
}));
jest.mock('../calendar', () => ({ CalendarSyncService: class {} }));
jest.mock('../gmail', () => ({ GmailService: class {} }));
jest.mock('../meetings', () => ({ MeetingsService: class {} }));
jest.mock('../redis', () => ({ RedisService: class {} }));
jest.mock('../common', () => ({
  CommunicationServiceClient: class {},
  GatewayMemoryClient: class {},
  McpToolBridgeClient: class {},
  VercelMcpClient: class {},
  WebSearchClient: class {},
}));

import { buildFollowUpSuggestionsPrompt } from './follow-up-suggestions';

describe('hidesMeetingSummaryCard', () => {
  let hides: typeof import('./chat.service').hidesMeetingSummaryCard;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:1/test';
    ({ hidesMeetingSummaryCard: hides } = await import('./chat.service'));
  });

  const summary = (brief: string | null) => ({
    type: 'meeting_summary',
    meeting: { id: 'mtg_1', title: 'Pricing Review', brief },
  });

  it('hides a meeting the agent read without saying the user asked to see it', () => {
    expect(hides(summary('Kept the free tier.'), { meetingId: 'mtg_1' })).toBe(true);
    expect(hides(summary('Kept the free tier.'), undefined)).toBe(true);
    expect(hides(summary('Kept the free tier.'), { showCard: false })).toBe(true);
  });

  it('shows it when the agent says the user asked for it', () => {
    expect(hides(summary('Kept the free tier.'), { meetingId: 'mtg_1', showCard: true })).toBe(
      false,
    );
  });

  it('hides a card with nothing in it, asked for or not', () => {
    expect(hides(summary(null), { showCard: true })).toBe(true);
    expect(hides(summary('   '), { showCard: true })).toBe(true);
    expect(hides({ type: 'meeting_summary', meeting: null }, { showCard: true })).toBe(true);
  });

  it('leaves every other result alone', () => {
    expect(hides({ type: 'calendar_event_preview' }, {})).toBe(false);
    expect(hides({ type: 'connect_prompt' }, undefined)).toBe(false);
  });
});

describe('follow-up suggestions in plain words', () => {
  it('asks for everyday wording only when told to', () => {
    const plain = buildFollowUpSuggestionsPrompt('Here is the plan.', 'make a plan', {
      plainWords: true,
    });
    const usual = buildFollowUpSuggestionsPrompt('Here is the plan.', 'make a plan');

    expect(plain).toContain("Never name the app's parts");
    expect(usual).not.toContain("Never name the app's parts");
    // Apart from that line the two prompts are the same.
    expect(plain.startsWith(usual)).toBe(true);
  });
});
