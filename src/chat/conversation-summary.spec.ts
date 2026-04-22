import {
  formatConversationSummaryForPrompt,
  splitHistoryForSummary,
  SUMMARY_RECENT_VERBATIM_COUNT,
  SUMMARY_TRIGGER_MESSAGE_COUNT,
  type ConversationSummary,
} from './conversation-summary';

describe('conversation-summary', () => {
  it('keeps recent turns verbatim and summarizes older safe turns', () => {
    const messages = Array.from({ length: SUMMARY_TRIGGER_MESSAGE_COUNT + 2 }, (_, index) => ({
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `message ${index + 1}`,
    }));

    const result = splitHistoryForSummary(messages);

    expect(result.messagesToSummarize).toHaveLength(12);
    expect(result.verbatimMessages).toHaveLength(SUMMARY_RECENT_VERBATIM_COUNT);
    expect(result.verbatimMessages[0]?.content).toBe(`message ${messages.length - 9}`);
  });

  it('does not summarize protected confirmation or disambiguation messages', () => {
    const messages = [
      ...Array.from({ length: SUMMARY_TRIGGER_MESSAGE_COUNT - 1 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `message ${index + 1}`,
      })),
      { role: 'assistant' as const, content: 'Prepared a preview that requires confirmation.' },
      { role: 'assistant' as const, content: 'Select a Vercel project to continue.' },
      { role: 'user' as const, content: 'latest turn' },
    ];

    const result = splitHistoryForSummary(messages);

    expect(result.verbatimMessages.map((message) => message.content)).toEqual(
      expect.arrayContaining([
        'Prepared a preview that requires confirmation.',
        'Select a Vercel project to continue.',
      ]),
    );
  });

  it('formats the summary into a prompt section', () => {
    const summary: ConversationSummary = {
      topics: ['task', 'vercel'],
      decisions: ['Ship onboarding fix this week'],
      actionItems: ['Create SAH-1'],
      entities: {
        tasks: [{ key: 'SAH-1', title: 'Fix onboarding', status: 'todo' }],
        meetings: [{ id: 'mtg_1', title: 'Planning', date: '2026-04-14' }],
        people: [{ name: 'Alex', role: 'Engineer' }],
        projects: [{ name: 'collabute-web', id: 'proj_1' }],
      },
      turnCount: 18,
    };

    const section = formatConversationSummaryForPrompt(summary);

    expect(section).toContain('## Previous Conversation Summary');
    expect(section).toContain('Topics: task, vercel');
    expect(section).toContain('Ship onboarding fix this week');
    expect(section).toContain('SAH-1 - Fix onboarding - todo');
    expect(section).toContain('Summarized turns: 18');
  });
});
