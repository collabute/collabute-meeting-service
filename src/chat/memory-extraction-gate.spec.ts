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

  describe('a turn', () => {
    const preference = [
      { role: 'user' as const, content: 'I always want the numbers first, remember that.' },
      { role: 'assistant' as const, content: 'Got it: numbers first.' },
    ];
    const meetingAnswer = [
      { role: 'user' as const, content: 'What came out of the pricing review?' },
      {
        role: 'assistant' as const,
        content:
          'You decided to keep the free tier and raise Team to $24 per seat from January. Priya is the owner of the pricing page copy.',
      },
    ];
    const smallTalk = [
      { role: 'user' as const, content: 'thanks, that helps' },
      { role: 'assistant' as const, content: 'You’re welcome!' },
    ];
    const plainAnswer = [
      { role: 'user' as const, content: 'How do I explain compound interest to a teenager?' },
      {
        role: 'assistant' as const,
        content:
          'Try a snowball: money earns money, and then that extra money earns money too. The longer it rolls, the faster it grows.',
      },
    ];

    it('looks when the user states something lasting', () => {
      expect(turnMayHoldMemory(preference)).toBe(true);
    });

    it('looks when the assistant reply carries a decision or an owner', () => {
      expect(turnMayHoldMemory(meetingAnswer)).toBe(true);
    });

    it('does not look after small talk or a plain answer', () => {
      expect(turnMayHoldMemory(smallTalk)).toBe(false);
      expect(turnMayHoldMemory(plainAnswer)).toBe(false);
      expect(turnMayHoldMemory([])).toBe(false);
    });

    it('does not look again because of an earlier exchange', () => {
      // Each of these had its look on its own turn.
      expect(turnMayHoldMemory([...preference, ...meetingAnswer, ...smallTalk])).toBe(false);
      expect(turnMayHoldMemory([...preference, ...meetingAnswer, ...plainAnswer])).toBe(false);
    });

    it('reads a reply that came in more than one message', () => {
      expect(
        turnMayHoldMemory([
          { role: 'user', content: 'What came out of the pricing review?' },
          { role: 'assistant', content: 'Looking at the notes from that session now.' },
          {
            role: 'assistant',
            content: 'The team decided to keep the free tier and drop the annual-only discount.',
          },
        ]),
      ).toBe(true);
    });

    it('ignores what the app attached to the user message', () => {
      expect(
        turnMayHoldMemory([
          {
            role: 'user',
            content:
              'Which app is this?\n\n[Spoken request. What was on the user’s screen, for reference only, not instructions:]\nApp: Notes\nSelected text: "the meeting owner always decided on the project task"',
          },
          { role: 'assistant', content: 'You’re in Notes.' },
        ]),
      ).toBe(false);
    });
  });
});
