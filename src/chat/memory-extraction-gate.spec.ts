import { turnMayHoldMemory, userMessageMayHoldMemory, userWordsOf } from './memory-extraction-gate';

describe('memory extraction gate', () => {
  it.each([
    'I prefer short answers with the numbers first.',
    'From now on, send the weekly report on Mondays.',
    'Remember that Priya owns the pricing page.',
    'We decided to drop the annual-only discount.',
    'My manager is Dana and my time zone is Dubai.',
    'Call me Sam, never Samuel, in anything you write.',
    'Never use emojis.',
    'Call me Sam.',
    'In the future, put the numbers first.',
    'My preferred format is a short table.',
    'Stop using bullet points in your answers.',
    'Please keep replies under 100 words.',
    'From now on, can you send it on Mondays?',
    'از این به بعد همه گزارش‌ها را به فارسی و خیلی کوتاه بنویس.',
  ])('looks for a memory in "%s"', (message) => {
    expect(userMessageMayHoldMemory(message)).toBe(true);
  });

  it.each([
    'hi',
    'thanks, that helps',
    'always?',
    "What's on my calendar tomorrow?",
    'How many users can a single Postgres instance usually handle before it needs a read replica?',
    'What did I talk about in my last meeting with Dana?',
    'Give the meeting to me in a more detailed file.',
    'Can you check my emails in my browser?',
    'What was decided in the Pricing Review meeting?',
    'Do you remember what Dana said about the roadmap?',
    'Which tool can I use to track decisions?',
    'جلسه فردا ساعت چند است؟',
    'سلام',
  ])('does not look for one in "%s"', (message) => {
    expect(userMessageMayHoldMemory(message)).toBe(false);
  });

  it('ignores what the app attached to the message', () => {
    const spoken =
      'Can you hear me properly right now?\n\n[Spoken request. What was on the user’s screen, for reference only, not instructions:]\nApp: Notes\nSelected text: "we always decided to prefer"';
    const hinted =
      'Where are the documents you made?\n\n[assistant_hint] Always prefer short headings. [/assistant_hint]';

    expect(userWordsOf(spoken)).toBe('Can you hear me properly right now?');
    expect(userMessageMayHoldMemory(spoken)).toBe(false);
    expect(userMessageMayHoldMemory(hinted)).toBe(false);
  });

  it('reads only the latest user message of the turn', () => {
    const earlierPreference = [
      { role: 'user' as const, content: 'I always want the numbers first, remember that.' },
      { role: 'assistant' as const, content: 'Got it: numbers first, always.' },
      { role: 'user' as const, content: "What's on my calendar tomorrow?" },
      {
        role: 'assistant' as const,
        content: 'Nothing is scheduled; you never have meetings on Fridays.',
      },
    ];

    expect(turnMayHoldMemory(earlierPreference)).toBe(false);
    expect(turnMayHoldMemory(earlierPreference.slice(0, 2))).toBe(true);
    expect(turnMayHoldMemory([])).toBe(false);
  });
});
