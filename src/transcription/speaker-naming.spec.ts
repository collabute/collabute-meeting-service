import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import {
  acceptSpeakerNames,
  applySpeakerNames,
  buildNamingTranscript,
  dominantRemoteLabel,
  meetingUrlKey,
  unnamedRemoteLabels,
} from './speaker-naming.util';

const generateText = jest.fn();
jest.mock('ai', () => ({
  generateText: (...args: unknown[]) => generateText(...args),
  Output: { object: (value: unknown) => value },
}));

/* oxlint-disable typescript/no-require-imports -- load after the ai mock */
const { SpeakerNamingService } =
  require('./speaker-naming.service') as typeof import('./speaker-naming.service');
/* oxlint-enable typescript/no-require-imports */

function chunk(
  speaker: StoredTranscriptChunk['speaker'],
  text: string,
  overrides: Partial<StoredTranscriptChunk> = {},
): StoredTranscriptChunk {
  return { speaker, text, startTime: 0, endTime: 1, timestamp: 0, ...overrides };
}

function drizzleReturning(results: Record<string, unknown[]>) {
  const tables: string[] = [];
  const orderBys: SQL[] = [];
  const select = jest.fn(() => ({
    from: (table: Table) => {
      const name = getTableName(table);
      tables.push(name);
      const result = results[name] ?? [];
      const limit = () => Promise.resolve(result);
      return {
        where: () =>
          Object.assign(Promise.resolve(result), {
            limit,
            orderBy: (order: SQL) => {
              orderBys.push(order);
              return { limit };
            },
          }),
      };
    },
  }));
  return { drizzle: { db: { select } }, tables, orderBys };
}

const meeting = {
  createdBy: 'user-1',
  mode: 'STANDARD',
  actualStart: new Date('2026-10-17T10:00:00Z'),
  actualEnd: new Date('2026-10-17T10:30:00Z'),
  scheduledStart: null,
  scheduledEnd: null,
  createdAt: new Date('2026-10-17T10:00:00Z'),
  meetingUrl: 'https://meet.google.com/abc-defg-hij?authuser=0',
};
const owner = { name: 'Behrooz Evans', email: 'behrooz@collabute.ai' };

function calendarEvent(overrides: Record<string, unknown> = {}) {
  return {
    startTime: new Date('2026-10-17T10:00:00Z'),
    endTime: new Date('2026-10-17T10:30:00Z'),
    meetingUrl: 'meet.google.com/abc-defg-hij',
    attendeeProfiles: [
      { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
      { email: 'sarah@acme.com', displayName: 'Sarah Lopez', avatarUrl: null },
      {
        email: 'c_123@resource.calendar.google.com',
        displayName: 'Boardroom',
        avatarUrl: null,
      },
    ],
    organizerEmail: 'behrooz@collabute.ai',
    organizerDisplayName: 'Behrooz Evans',
    selfAttendeeEmail: 'behrooz@collabute.ai',
    ...overrides,
  };
}

function service(results: Record<string, unknown[]>, available = true) {
  const ai = {
    isAvailable: jest.fn().mockReturnValue(available),
    getLanguageModel: jest.fn().mockReturnValue('model'),
  };
  const { drizzle, tables, orderBys } = drizzleReturning(results);
  return { naming: new SpeakerNamingService(drizzle as never, ai as never), tables, orderBys };
}

describe('speaker naming utils', () => {
  it('keys Meet links by meeting code and other links by host, path and query', () => {
    expect(meetingUrlKey('https://meet.google.com/abc-defg-hij?authuser=0')).toBe(
      'meet:abc-defg-hij',
    );
    expect(meetingUrlKey('meet.google.com/ABC-defg-hij/')).toBe('meet:abc-defg-hij');
    expect(meetingUrlKey('meet.google.com/_meet/abc-defg-hij?ijlm=1')).toBe('meet:abc-defg-hij');
    expect(meetingUrlKey('HTTP://www.Example.com/Room/?x=1#y')).toBe('example.com/Room?x=1');
    expect(meetingUrlKey('https://zoom.us/profile')).toBe('zoom.us/profile');
    expect(meetingUrlKey('https://acme.webex.com/acme/j.php?MTID=m111')).not.toBe(
      meetingUrlKey('https://acme.webex.com/acme/j.php?MTID=m222'),
    );
    expect(meetingUrlKey('https://meet.google.com/xyz-abcd-efg')).not.toBe(
      meetingUrlKey('https://meet.google.com/abc-defg-hij'),
    );
    for (const zoom of [
      'https://us06web.zoom.us/j/8123456789',
      'acme.zoom.us/j/8123456789?pwd=x',
      'https://zoom.us/wc/join/8123456789',
      'https://app.zoom.us/wc/8123456789/join',
    ]) {
      expect(meetingUrlKey(zoom)).toBe('zoom:8123456789');
    }
    expect(meetingUrlKey('https://zoom.us/join?confno=8123456789&pwd=x')).toBe('zoom:8123456789');
    expect(meetingUrlKey('https://acme.zoomgov.com/j/8123456789')).toBe('zoom:8123456789');
    expect(meetingUrlKey('https://zoom.us/j/8123456780')).not.toBe('zoom:8123456789');
    expect(meetingUrlKey('https://zoom.us/join?confno=1111111111')).not.toBe(
      meetingUrlKey('https://zoom.us/join?confno=2222222222'),
    );
    expect(meetingUrlKey(null)).toBeNull();
    expect(meetingUrlKey('   ')).toBeNull();
  });

  it('keys Teams links by their meetup-join thread, in the path or the fragment', () => {
    const thread = '19:meeting_abc123@thread.v2';
    for (const teams of [
      `https://teams.microsoft.com/l/meetup-join/${encodeURIComponent(thread)}/0?context=%7b%7d`,
      `https://teams.microsoft.com/v2/?meetingjoin=true#/l/meetup-join/${encodeURIComponent(thread)}/0?anon=true`,
      `https://teams.microsoft.com/l/meetup-join/${thread.toUpperCase()}/0`,
      'https://teams.microsoft.com/l/meetup-join/19%253ameeting_abc123%2540thread.v2/0',
    ]) {
      expect(meetingUrlKey(teams)).toBe(`teams:${thread}`);
    }
    expect(
      meetingUrlKey('https://teams.microsoft.com/l/meetup-join/19%3ameeting_other%40thread.v2/0'),
    ).not.toBe(`teams:${thread}`);
    expect(
      meetingUrlKey('https://teams.microsoft.com/v2/?meetingjoin=true#/conversations'),
    ).toBeNull();
    expect(meetingUrlKey('https://teams.microsoft.com/v2/')).toBeNull();
    expect(meetingUrlKey('https://teams.microsoft.com/meet/2345678901?p=abcDEF')).toBe(
      'teams:meet:2345678901',
    );
    expect(meetingUrlKey('teams.live.com/meet/2345678901/')).toBe('teams:meet:2345678901');
    expect(meetingUrlKey('https://teams.live.com/meet/2345678900')).not.toBe(
      'teams:meet:2345678901',
    );
  });

  it('only asks about remote labels that have no name yet', () => {
    expect(
      unnamedRemoteLabels([
        chunk('me', 'hi'),
        chunk('them-1', 'hello'),
        chunk('them-0', 'hey', { speakerDisplayName: 'Kenny Meyer' }),
        chunk('room', 'x'),
      ]),
    ).toEqual(['them-1']);
  });

  it('finds a dominant remote voice only when it carries most of the speech', () => {
    expect(
      dominantRemoteLabel(
        [chunk('them-0', 'a long answer about the roadmap and the launch'), chunk('them-1', 'ok')],
        ['them-0', 'them-1'],
      ),
    ).toBe('them-0');
    expect(
      dominantRemoteLabel(
        [chunk('them-0', 'an answer of some length'), chunk('them-1', 'another answer, as long')],
        ['them-0', 'them-1'],
      ),
    ).toBeNull();
  });

  it('keeps the start and end of long transcripts', () => {
    const chunks = Array.from({ length: 200 }, (_, index) => chunk('them-0', `line ${index}`));
    const transcript = buildNamingTranscript(chunks, null, 400);
    expect(transcript.startsWith('them-0: line 0')).toBe(true);
    expect(transcript).toContain('[...]');
    expect(transcript.endsWith('them-0: line 199')).toBe(true);
    expect(transcript.length).toBeLessThanOrEqual(420);
  });

  const transcript = [
    'me (Behrooz Evans): Thanks for joining, Sarah.',
    'them-0: Happy to be here.',
    'them-1: I am the CTO.',
    'them-2: Hi everyone, this is Kenny from support.',
    'them-1: Kenny, can you share the numbers?',
    'them-0: Sounds good.',
  ].join('\n');

  it('accepts self-introductions and the person who answers a greeting', () => {
    const names = acceptSpeakerNames(
      [
        {
          label: 'them-0',
          name: 'Sarah',
          evidence: 'me (Behrooz Evans): Thanks for joining, Sarah.',
          confidence: 0.9,
        },
        {
          label: 'them-2',
          name: 'Kenny',
          evidence: 'Hi everyone, this is Kenny from support',
          confidence: 0.9,
        },
      ],
      {
        labels: ['them-0', 'them-1', 'them-2'],
        candidates: ['Sarah Lopez', 'Kenny Meyer'],
        transcript,
      },
    );
    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez', 'them-2': 'Kenny Meyer' });
  });

  it('rejects evidence that does not contain the name, even for a listed participant', () => {
    const names = acceptSpeakerNames(
      [{ label: 'them-0', name: 'Sarah Lopez', evidence: 'Sounds good.', confidence: 0.95 }],
      { labels: ['them-0'], candidates: ['Sarah Lopez'], transcript },
    );
    expect(names.size).toBe(0);
  });

  it('rejects a speaker who only addresses someone else by name', () => {
    const names = acceptSpeakerNames(
      [
        {
          label: 'them-1',
          name: 'Kenny',
          evidence: 'Kenny, can you share the numbers?',
          confidence: 0.9,
        },
      ],
      { labels: ['them-1'], candidates: [], transcript },
    );
    expect(names.size).toBe(0);
  });

  it('rejects names spoken in speaker prefixes, invented lines, low confidence and the recorder', () => {
    const names = acceptSpeakerNames(
      [
        {
          label: 'them-0',
          name: 'Behrooz Evans',
          evidence: 'me (Behrooz Evans): Thanks for joining',
          confidence: 0.99,
        },
        { label: 'them-1', name: 'Alex', evidence: 'Alex said this earlier', confidence: 0.99 },
        { label: 'them-2', name: 'Kenny', evidence: 'this is Kenny from support', confidence: 0.5 },
      ],
      {
        labels: ['them-0', 'them-1', 'them-2'],
        candidates: [],
        transcript,
        excludedNames: ['Behrooz Evans'],
      },
    );
    expect(names.size).toBe(0);
  });

  it('does not guess between two participants who share a first name', () => {
    const names = acceptSpeakerNames(
      [
        {
          label: 'them-2',
          name: 'Kenny',
          evidence: 'this is Kenny from support',
          confidence: 0.9,
        },
      ],
      { labels: ['them-2'], candidates: ['Kenny Meyer', 'Kenny Ortiz'], transcript },
    );
    expect(Object.fromEntries(names)).toEqual({ 'them-2': 'Kenny' });
  });

  it('gives one name to one label only, keeping the most confident proposal', () => {
    const names = acceptSpeakerNames(
      [
        { label: 'them-0', name: 'Kenny', evidence: 'this is Kenny from support', confidence: 0.8 },
        {
          label: 'them-2',
          name: 'Kenny',
          evidence: 'this is Kenny from support',
          confidence: 0.95,
        },
      ],
      { labels: ['them-0', 'them-2'], candidates: [], transcript },
    );
    expect(Object.fromEntries(names)).toEqual({ 'them-2': 'Kenny' });
  });

  it('gives the guest, not the host, the name from a podcast intro', () => {
    const intro = [
      "them-0: Welcome to the show. Today, here's my conversation with Kenny Smith.",
      'them-0: He has written three books.',
      'them-1: Thanks for having me.',
    ].join('\n');
    const proposals = (label: string) => [
      {
        label,
        name: 'Kenny Smith',
        evidence: "Today, here's my conversation with Kenny Smith.",
        confidence: 0.9,
      },
    ];
    const input = { labels: ['them-0', 'them-1'], candidates: [], transcript: intro };
    expect(acceptSpeakerNames(proposals('them-0'), input).size).toBe(0);
    expect(Object.fromEntries(acceptSpeakerNames(proposals('them-1'), input))).toEqual({
      'them-1': 'Kenny Smith',
    });
  });

  it('ignores names mentioned in passing, by the speaker or before the next voice', () => {
    const passing = ['them-0: I talked to Maria about this yesterday.', 'them-1: Okay.'].join('\n');
    for (const label of ['them-0', 'them-1']) {
      expect(
        acceptSpeakerNames(
          [{ label, name: 'Maria', evidence: 'I talked to Maria about this', confidence: 0.95 }],
          { labels: ['them-0', 'them-1'], candidates: [], transcript: passing },
        ).size,
      ).toBe(0);
    }
  });

  it("never gives a remote voice the recorder's first name", () => {
    const greeting = ["me (Behrooz Evans): Hi, I'm Behrooz.", 'them-2: Nice to meet you.'].join(
      '\n',
    );
    const names = acceptSpeakerNames(
      [{ label: 'them-2', name: 'Behrooz', evidence: "Hi, I'm Behrooz.", confidence: 0.95 }],
      {
        labels: ['them-2'],
        candidates: [],
        transcript: greeting,
        excludedNames: ['Behrooz Evans'],
      },
    );
    expect(names.size).toBe(0);
  });

  const reject: Array<[string, string, string, string]> = [
    ["them-0: I'm Kenny's manager, by the way.", 'them-0', 'Kenny', "I'm Kenny's manager"],
    ["them-0: Honestly this is Kenny's idea.", 'them-0', 'Kenny', "this is Kenny's idea"],
    ["them-0: It's Maria's turn now.", 'them-0', 'Maria', "It's Maria's turn"],
    ["them-0: It's sunny here today.", 'them-0', 'Sunny', "It's sunny here today"],
    [
      "them-1: Who just joined?\nthem-0: It's Kenny, he dialed in.",
      'them-0',
      'Kenny',
      "It's Kenny, he dialed in",
    ],
    ['them-0: Call me, Kenny, when you land.', 'them-0', 'Kenny', 'Call me, Kenny, when you land'],
    [
      'them-0: Kenny here is going to walk us through it.',
      'them-0',
      'Kenny',
      'Kenny here is going to walk',
    ],
    [
      "them-0: Okay, here's Kenny's slide.\nthem-1: Looks good.",
      'them-1',
      'Kenny',
      "here's Kenny's slide",
    ],
    [
      'them-0: We should probably ask Kenny.\nthem-1: Agreed.',
      'them-1',
      'Kenny',
      'We should probably ask Kenny',
    ],
    ['them-0: Kenny? No, he left.\nthem-1: Right.', 'them-1', 'Kenny', 'Kenny? No, he left.'],
    [
      'them-0: Thanks Kenny. Maria, you are up.\nthem-1: Sure.',
      'them-1',
      'Kenny',
      'Thanks Kenny. Maria',
    ],
    [
      ['me: Hey Kenny.', 'me: one', 'me: two', 'me: three', 'them-0: Hello.'].join('\n'),
      'them-0',
      'Kenny',
      'Hey Kenny.',
    ],
  ];
  reject.push(
    [
      'me: Okay, thank you, Sarah.\nthem-1: Yesterday I fixed it.',
      'them-1',
      'Sarah',
      'thank you, Sarah.',
    ],
    [
      'me: Hey Sarah, hey Tom, thanks for joining.\nthem-1: Hey!',
      'them-1',
      'Sarah',
      'Hey Sarah, hey Tom',
    ],
    [
      'them-1: Welcome back everyone.\nthem-0: Joining us today is Andrew Skull.\nthem-1: Yeah, super excited.',
      'them-1',
      'Andrew Skull',
      'Joining us today is Andrew Skull.',
    ],
    ["them-0: Hi, I'm Sarah.", 'them-0', 'Sarah Lopez', "Hi, I'm Sarah."],
  );
  it.each(reject)('names nobody for %j', (lines, label, name, evidence) => {
    expect(
      acceptSpeakerNames([{ label, name, evidence, confidence: 0.9 }], {
        labels: ['them-0', 'them-1'],
        candidates: ['Sunny Patel'],
        transcript: lines,
      }).size,
    ).toBe(0);
  });

  const accept: Array<[string, string, string, string]> = [
    ["them-0: Hi everyone, my name's Kenny.", 'them-0', 'Kenny', "my name's Kenny"],
    ['them-0: Kenny from Acme here, sorry I am late.', 'them-0', 'Kenny', 'Kenny from Acme here'],
    ["them-0: I'm, uh, Kenny, I run support.", 'them-0', 'Kenny', "I'm, uh, Kenny"],
    [
      'them-0: My guest today is Kenny Smith.\nthem-1: Glad to be here.',
      'them-1',
      'Kenny Smith',
      'My guest today is Kenny Smith',
    ],
    [
      "them-0: And now, dear friends, here's Andrew Skull.\nthem-0: Let's start.\nthem-1: Sure.",
      'them-1',
      'Andrew Skull',
      "here's Andrew Skull",
    ],
    [
      'them-0: Thanks for joining, Sarah.\nthem-1: Happy to be here.',
      'them-1',
      'Sarah',
      'Thanks for joining, Sarah.',
    ],
  ];
  accept.push(
    [
      'me: Hey, Sarah, good to see you.\nthem-1: You too.',
      'them-1',
      'Sarah',
      'Hey, Sarah, good to see you.',
    ],
    ['me: Hi, Sarah! How are you?\nthem-1: Great.', 'them-1', 'Sarah', 'Hi, Sarah! How are you?'],
    ["me: Go ahead, Kenny, you're up.\nthem-1: Thanks.", 'them-1', 'Kenny', 'Go ahead, Kenny'],
  );
  it.each(accept)('names the speaker for %j', (lines, label, name, evidence) => {
    expect(
      acceptSpeakerNames([{ label, name, evidence, confidence: 0.9 }], {
        labels: ['them-0', 'them-1'],
        candidates: [],
        transcript: lines,
      }).get(label),
    ).toBe(name);
  });

  it('does not swap a spoken surname for a different candidate', () => {
    const names = acceptSpeakerNames(
      [
        {
          label: 'them-0',
          name: 'Kenny Lee',
          evidence: "I'm Kenny Lee from Acme",
          confidence: 0.9,
        },
      ],
      {
        labels: ['them-0'],
        candidates: ['Kenny Smith'],
        transcript: "them-0: I'm Kenny Lee from Acme.",
      },
    );
    expect(names.get('them-0')).toBe('Kenny Lee');
  });

  it('does not reach across the cut marker for the next voice', () => {
    const cut = ['them-0: Welcome, Kenny!', '[...]', 'them-1: Sounds good.'].join('\n');
    expect(
      acceptSpeakerNames(
        [{ label: 'them-1', name: 'Kenny', evidence: 'Welcome, Kenny!', confidence: 0.9 }],
        { labels: ['them-1'], candidates: [], transcript: cut },
      ).size,
    ).toBe(0);
  });

  it('never overwrites a name that browser attribution already found', () => {
    const named = applySpeakerNames(
      [
        chunk('them-0', 'a', { speakerDisplayName: 'Kenny Meyer' }),
        chunk('them-0', 'b'),
        chunk('me', 'c'),
      ],
      new Map([['them-0', 'Sarah Lopez']]),
    );
    expect(named.map((value) => value.speakerDisplayName)).toEqual([
      'Kenny Meyer',
      'Sarah Lopez',
      undefined,
    ]);
  });
});

describe('SpeakerNamingService', () => {
  beforeEach(() => generateText.mockReset());

  it('names the one remote voice after the only other attendee of the linked calendar event without a model call', async () => {
    const { naming, tables } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [calendarEvent()],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', [
      chunk('me', 'hi'),
      chunk('them-0', 'hello there, thanks for having me today'),
      chunk('them-1', 'ok'),
    ]);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez' });
    expect(generateText).not.toHaveBeenCalled();
    expect(tables).toEqual(['meetings', 'user', 'meeting_participants', 'calendar_events']);
  });

  const oneOnOne = [
    chunk('me', 'hi'),
    chunk('them-0', 'hello there, thanks for having me today'),
    chunk('them-1', 'ok'),
  ];

  it('never names a voice without evidence from an overlapping event for another call', async () => {
    for (const eventUrl of [null, 'https://zoom.us/j/987654']) {
      const { naming } = service(
        {
          meetings: [meeting],
          user: [owner],
          meeting_participants: [],
          calendar_events: [calendarEvent({ meetingUrl: eventUrl })],
        },
        false,
      );
      await expect(naming.nameSpeakers('meeting-1', 'org-1', oneOnOne)).resolves.toEqual(new Map());
    }
    expect(generateText).not.toHaveBeenCalled();
  });

  it('never names a voice without evidence when the meeting has no link', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [{ ...meeting, meetingUrl: null }],
      user: [owner],
      meeting_participants: [],
      calendar_events: [calendarEvent()],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    // An unlinked event's attendees are still offered to the model, which must quote evidence.
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual(['Sarah Lopez']);
  });

  it('does not shortcut when an unlinked overlapping event adds other names', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [
        { displayName: 'Sarah Lopez', email: 'sarah@acme.com', matchedUserId: null },
      ],
      calendar_events: [
        calendarEvent({
          meetingUrl: null,
          attendeeProfiles: [
            { email: 'tom@doers.com', displayName: 'Tom Doer', avatarUrl: null },
            { email: 'ann@doers.com', displayName: 'Ann Doer', avatarUrl: null },
          ],
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual([
      'Sarah Lopez',
      'Tom Doer',
      'Ann Doer',
    ]);
  });

  it('never treats a shared group calendar attendee as a person', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent({
          attendeeProfiles: [
            { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
            {
              email: 'c_abc123@group.calendar.google.com',
              displayName: 'The Doers Company',
              avatarUrl: null,
            },
            {
              email: 'en.usa#holiday@group.v.calendar.google.com',
              displayName: 'Holidays',
              avatarUrl: null,
            },
          ],
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual([]);
  });

  it('does not name a voice after a calendar organizer who is not an attendee', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent({
          attendeeProfiles: [
            { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
          ],
          organizerEmail: 'doers@group.calendar.google.com',
          organizerDisplayName: 'The Doers Company',
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual([]);
  });

  it('prefers the calendar event linked to this meeting over the one that overlaps most', async () => {
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent({
          meetingUrl: null,
          attendeeProfiles: [{ email: 'tom@doers.com', displayName: 'Tom Doer', avatarUrl: null }],
        }),
        calendarEvent({ startTime: new Date('2026-10-17T10:10:00Z') }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez' });
    expect(generateText).not.toHaveBeenCalled();
  });

  it('offers an organizer missing from the attendees to the model, never to the shortcut', async () => {
    const outlookEvent = calendarEvent({
      attendeeProfiles: [
        { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
      ],
      organizerEmail: 'sarah@acme.com',
      organizerDisplayName: 'Sarah Lopez',
    });
    const offline = service(
      {
        meetings: [meeting],
        user: [owner],
        meeting_participants: [],
        calendar_events: [outlookEvent],
      },
      false,
    );
    await expect(offline.naming.nameSpeakers('meeting-1', 'org-1', oneOnOne)).resolves.toEqual(
      new Map(),
    );

    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [outlookEvent],
    });
    await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual(['Sarah Lopez']);
  });

  it('counts people on the call by email, not by name', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [
        { displayName: 'Sarah Lopez', email: 'sarah@acme.com', matchedUserId: null },
      ],
      calendar_events: [
        calendarEvent({
          attendeeProfiles: [
            { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
            { email: 'sarah@acme.com', displayName: 'Sarah Lopez', avatarUrl: null },
            { email: 'tom@acme.com', displayName: null, avatarUrl: null },
          ],
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it('does not shortcut when the one person on the call has no usable name', async () => {
    const { naming } = service(
      {
        meetings: [meeting],
        user: [owner],
        meeting_participants: [],
        calendar_events: [
          calendarEvent({
            attendeeProfiles: [
              { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
              { email: 'sarah@acme.com', displayName: 'sarah@acme.com', avatarUrl: null },
            ],
          }),
        ],
      },
      false,
    );

    await expect(naming.nameSpeakers('meeting-1', 'org-1', oneOnOne)).resolves.toEqual(new Map());
  });

  it('uses the linked event for a live meeting that has no end yet', async () => {
    const live = {
      ...meeting,
      actualStart: new Date('2026-10-17T10:05:00Z'),
      actualEnd: null,
    };
    const { naming, orderBys } = service({
      meetings: [live],
      user: [owner],
      meeting_participants: [],
      calendar_events: [calendarEvent()],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez' });
    expect(generateText).not.toHaveBeenCalled();
    const order = new PgDialect().sqlToQuery(orderBys[0]!);
    expect(order.sql).toBe(
      'abs(extract(epoch from ("calendar_events"."start_time" - $1::timestamptz)))',
    );
    expect(order.params).toEqual(['2026-10-17T10:05:00.000Z']);

    const unlinked = service(
      {
        meetings: [live],
        user: [owner],
        meeting_participants: [],
        calendar_events: [calendarEvent({ meetingUrl: null })],
      },
      false,
    );
    await expect(unlinked.naming.nameSpeakers('meeting-1', 'org-1', oneOnOne)).resolves.toEqual(
      new Map(),
    );
  });

  it('names the voice from the overlapping linked event when the next event reuses the link', async () => {
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent(),
        calendarEvent({
          startTime: new Date('2026-10-17T10:30:00Z'),
          endTime: new Date('2026-10-17T11:00:00Z'),
          attendeeProfiles: [{ email: 'tom@doers.com', displayName: 'Tom Doer', avatarUrl: null }],
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez' });
  });

  it('does not pick a back-to-back event that reuses the link once the meeting has ended', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent({
          startTime: new Date('2026-10-17T10:28:00Z'),
          endTime: new Date('2026-10-17T11:00:00Z'),
          attendeeProfiles: [{ email: 'tom@doers.com', displayName: 'Tom Doer', avatarUrl: null }],
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual([]);
  });

  const personalRoom = 'https://us06web.zoom.us/j/8123456789';
  const roomEvent = (person: string, start: string, end: string) =>
    calendarEvent({
      meetingUrl: `${personalRoom}?pwd=x`,
      startTime: new Date(`2026-10-17T${start}:00Z`),
      endTime: new Date(`2026-10-17T${end}:00Z`),
      attendeeProfiles: [
        { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
        { email: `${person.toLowerCase()}@acme.com`, displayName: person, avatarUrl: null },
      ],
    });
  const roomMeeting = (start: string, end: string | null) => ({
    ...meeting,
    meetingUrl: personalRoom,
    actualStart: new Date(`2026-10-17T${start}:00Z`),
    actualEnd: end ? new Date(`2026-10-17T${end}:00Z`) : null,
  });

  it('picks the reused-link event that overlaps an ended meeting most, not the first row', async () => {
    const { naming } = service({
      meetings: [roomMeeting('10:05', '10:33')],
      user: [owner],
      meeting_participants: [],
      calendar_events: [roomEvent('Bob', '10:30', '11:00'), roomEvent('Alice', '10:00', '10:30')],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Alice' });
    expect(generateText).not.toHaveBeenCalled();
  });

  it('does not shortcut when an ended meeting overlaps two reused-link events with different people', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [roomMeeting('10:16', '10:40')],
      user: [owner],
      meeting_participants: [],
      calendar_events: [roomEvent('Bob', '10:30', '11:00'), roomEvent('Alice', '10:00', '10:30')],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual(['Alice']);
  });

  it('does not shortcut a live meeting between two reused-link events with different people', async () => {
    const { naming } = service(
      {
        meetings: [roomMeeting('10:29', null)],
        user: [owner],
        meeting_participants: [],
        calendar_events: [roomEvent('Carol', '10:30', '11:00'), roomEvent('Bob', '10:00', '10:30')],
      },
      false,
    );

    await expect(naming.nameSpeakers('meeting-1', 'org-1', oneOnOne)).resolves.toEqual(new Map());
  });

  it('shortcuts a live meeting when every reused-link event has the same people', async () => {
    const { naming } = service({
      meetings: [roomMeeting('10:29', null)],
      user: [owner],
      meeting_participants: [],
      calendar_events: [roomEvent('Bob', '10:30', '11:00'), roomEvent('Bob', '10:00', '10:30')],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Bob' });
  });

  it('does not shortcut when two reused-link events with different people are running at a live start', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [roomMeeting('10:16', null)],
      user: [owner],
      meeting_participants: [],
      calendar_events: [roomEvent('Bob', '10:15', '10:45'), roomEvent('Alice', '10:00', '10:30')],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(names.size).toBe(0);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it('keeps the shortcut for a 1:1 organized by an account that does not attend', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const doersEvent = calendarEvent({
      organizerEmail: 'hello@doers.com',
      organizerDisplayName: 'The Doers Company',
    });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [doersEvent],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez' });
    expect(generateText).not.toHaveBeenCalled();

    // When the model runs instead (Sarah's voice is already named), it still
    // sees the organizer as a candidate.
    const split = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [doersEvent],
    });
    await split.naming.nameSpeakers('meeting-1', 'org-1', [
      chunk('them-0', 'Sarah here.', { speakerDisplayName: 'Sarah Lopez' }),
      chunk('them-1', 'hello'),
    ]);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual([
      'Sarah Lopez',
      'The Doers Company',
    ]);
  });

  it('does not count an organizer twice when they are also an attendee under another spelling', async () => {
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent({ organizerEmail: 'Sarah@acme.com', organizerDisplayName: 'Sarah L.' }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', oneOnOne);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez' });
    expect(generateText).not.toHaveBeenCalled();
  });

  it('ignores an unlinked calendar event that does not really overlap the recording', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [],
      calendar_events: [
        calendarEvent({
          meetingUrl: null,
          startTime: new Date('2026-10-17T10:28:00Z'),
          endTime: new Date('2026-10-17T11:00:00Z'),
        }),
      ],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', [chunk('them-0', 'hello')]);

    expect(names.size).toBe(0);
    expect(JSON.parse(generateText.mock.calls[0][0].prompt).participants).toEqual([]);
  });

  it('asks the model when voices are evenly split and keeps grounded answers', async () => {
    generateText.mockResolvedValue({
      output: {
        speakers: [
          {
            label: 'them-0',
            name: 'Kenny',
            evidence: 'them-0: Kenny here, I can take that.',
            confidence: 0.92,
          },
          { label: 'them-1', name: 'Priya Shah', evidence: 'Sounds good.', confidence: 0.9 },
        ],
      },
    });
    const { naming } = service({
      meetings: [meeting],
      user: [owner],
      meeting_participants: [
        { displayName: 'Kenny Meyer', email: 'kenny@acme.com', matchedUserId: null },
        { displayName: 'Priya Shah', email: 'priya@acme.com', matchedUserId: null },
      ],
      calendar_events: [],
    });

    const names = await naming.nameSpeakers('meeting-1', 'org-1', [
      chunk('me', 'Who can take the bug?'),
      chunk('them-0', 'Kenny here, I can take that.'),
      chunk('them-1', 'Sounds good.'),
    ]);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Kenny Meyer' });
    const request = JSON.parse(generateText.mock.calls[0][0].prompt);
    expect(request.labelsToName).toEqual(['them-0', 'them-1']);
    expect(request.recorder).toBe('Behrooz Evans');
    expect(request.participants).toEqual(['Kenny Meyer', 'Priya Shah']);
    expect(generateText.mock.calls[0][0].model).toBe('model');
  });

  it('leaves labels unnamed when the model fails', async () => {
    generateText.mockRejectedValue(new Error('timeout'));
    const { naming } = service({ meetings: [meeting], user: [owner] });

    await expect(
      naming.nameSpeakers('meeting-1', 'org-1', [chunk('them-0', 'hello')]),
    ).resolves.toEqual(new Map());
  });

  it('includes the recorder as a candidate in meeting-room mode', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const { naming } = service({ meetings: [{ ...meeting, mode: 'MEETING_ROOM' }], user: [owner] });

    await naming.nameSpeakers('meeting-1', 'org-1', [chunk('them-0', 'hello')]);

    const request = JSON.parse(generateText.mock.calls[0][0].prompt);
    expect(request.recorder).toBeNull();
    expect(request.participants).toEqual(['Behrooz Evans']);
  });

  it('does nothing when every speaker is already named', async () => {
    const { naming, tables } = service({});
    await expect(naming.nameSpeakers('meeting-1', 'org-1', [chunk('me', 'hi')])).resolves.toEqual(
      new Map(),
    );
    expect(generateText).not.toHaveBeenCalled();
    expect(tables).toEqual([]);
  });
});
