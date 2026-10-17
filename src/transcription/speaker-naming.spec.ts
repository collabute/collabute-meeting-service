import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import {
  acceptSpeakerNames,
  applySpeakerNames,
  buildNamingTranscript,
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

function drizzleReturning(results: unknown[][]) {
  const queue = [...results];
  const select = jest.fn(() => {
    const result = queue.shift() ?? [];
    const where = () =>
      Object.assign(Promise.resolve(result), { limit: () => Promise.resolve(result) });
    return { from: () => ({ where }) };
  });
  return { db: { select } };
}

const meeting = {
  createdBy: 'user-1',
  mode: 'STANDARD',
  actualStart: new Date('2026-10-17T10:00:00Z'),
  actualEnd: new Date('2026-10-17T10:30:00Z'),
  scheduledStart: null,
  scheduledEnd: null,
  createdAt: new Date('2026-10-17T10:00:00Z'),
};
const owner = { name: 'Behrooz Evans', email: 'behrooz@collabute.ai' };

function service(results: unknown[][], available = true) {
  const ai = {
    isAvailable: jest.fn().mockReturnValue(available),
    getLanguageModel: jest.fn().mockReturnValue('model'),
  };
  return new SpeakerNamingService(drizzleReturning(results) as never, ai as never);
}

describe('speaker naming utils', () => {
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

  it('keeps the start and end of long transcripts', () => {
    const chunks = Array.from({ length: 200 }, (_, index) => chunk('them-0', `line ${index}`));
    const transcript = buildNamingTranscript(chunks, null, 400);
    expect(transcript.startsWith('them-0: line 0')).toBe(true);
    expect(transcript).toContain('[...]');
    expect(transcript.endsWith('them-0: line 199')).toBe(true);
    expect(transcript.length).toBeLessThanOrEqual(420);
  });

  it('accepts only names grounded in quoted transcript lines or known participants', () => {
    const transcript = [
      'me (Behrooz Evans): Thanks for joining, Sarah.',
      'them-0: Happy to be here.',
      'them-1: I am the CTO.',
      'them-2: Hi everyone, this is Kenny from support.',
    ].join('\n');
    const names = acceptSpeakerNames(
      [
        {
          label: 'them-0',
          name: 'Sarah',
          evidence: 'me (Behrooz Evans): Thanks for joining, Sarah.',
          confidence: 0.9,
        },
        { label: 'them-1', name: 'Alex', evidence: 'them-1: I am the CTO.', confidence: 0.95 },
        {
          label: 'them-2',
          name: 'Kenny',
          evidence: 'Hi everyone, this is Kenny from support',
          confidence: 0.9,
        },
        { label: 'them-3', name: 'Nobody', evidence: 'invented line', confidence: 0.99 },
      ],
      {
        labels: ['them-0', 'them-1', 'them-2'],
        candidates: ['Sarah Lopez', 'Kenny Meyer'],
        transcript,
      },
    );
    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez', 'them-2': 'Kenny Meyer' });
  });

  it('rejects low-confidence and unquoted proposals', () => {
    const names = acceptSpeakerNames(
      [
        { label: 'them-0', name: 'Sarah', evidence: 'Thanks Sarah', confidence: 0.4 },
        { label: 'them-1', name: 'Sarah', evidence: 'Sarah said this', confidence: 0.9 },
      ],
      { labels: ['them-0', 'them-1'], candidates: [], transcript: 'me: Thanks Sarah' },
    );
    expect(names.size).toBe(0);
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

  it('names every remote label after the only other calendar attendee without a model call', async () => {
    const naming = service([
      [meeting],
      [owner],
      [],
      [
        {
          startTime: new Date('2026-10-17T10:00:00Z'),
          endTime: new Date('2026-10-17T10:30:00Z'),
          attendeeProfiles: [
            { email: 'behrooz@collabute.ai', displayName: 'Behrooz Evans', avatarUrl: null },
            { email: 'sarah@acme.com', displayName: 'Sarah Lopez', avatarUrl: null },
          ],
          organizerEmail: 'behrooz@collabute.ai',
          organizerDisplayName: 'Behrooz Evans',
          selfAttendeeEmail: 'behrooz@collabute.ai',
        },
      ],
    ]);

    const names = await naming.nameSpeakers('meeting-1', 'org-1', [
      chunk('me', 'hi'),
      chunk('them-0', 'hello'),
      chunk('them-1', 'also me'),
    ]);

    expect(Object.fromEntries(names)).toEqual({ 'them-0': 'Sarah Lopez', 'them-1': 'Sarah Lopez' });
    expect(generateText).not.toHaveBeenCalled();
  });

  it('asks the model when there is more than one candidate and keeps grounded answers', async () => {
    generateText.mockResolvedValue({
      output: {
        speakers: [
          {
            label: 'them-0',
            name: 'Kenny',
            evidence: 'them-0: Kenny here, I can take that.',
            confidence: 0.92,
          },
          { label: 'them-1', name: 'Priya', evidence: null, confidence: 0.6 },
        ],
      },
    });
    const naming = service([
      [meeting],
      [owner],
      [
        { displayName: 'Kenny Meyer', email: 'kenny@acme.com', matchedUserId: null },
        { displayName: 'Priya Shah', email: 'priya@acme.com', matchedUserId: null },
      ],
      [],
    ]);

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
  });

  it('leaves labels unnamed when the model fails', async () => {
    generateText.mockRejectedValue(new Error('timeout'));
    const naming = service([[meeting], [owner], [], []]);

    await expect(
      naming.nameSpeakers('meeting-1', 'org-1', [chunk('them-0', 'hello')]),
    ).resolves.toEqual(new Map());
  });

  it('includes the recorder as a candidate in meeting-room mode', async () => {
    generateText.mockResolvedValue({ output: { speakers: [] } });
    const naming = service([[{ ...meeting, mode: 'MEETING_ROOM' }], [owner], [], []]);

    await naming.nameSpeakers('meeting-1', 'org-1', [chunk('them-0', 'hello')]);

    const request = JSON.parse(generateText.mock.calls[0][0].prompt);
    expect(request.recorder).toBeNull();
    expect(request.participants).toEqual(['Behrooz Evans']);
  });

  it('does nothing when every speaker is already named', async () => {
    const naming = service([]);
    await expect(
      naming.nameSpeakers('meeting-1', 'org-1', [chunk('me', 'hi')]),
    ).resolves.toEqual(new Map());
    expect(generateText).not.toHaveBeenCalled();
  });
});
