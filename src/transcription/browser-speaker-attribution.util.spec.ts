import {
  browserSpeakerBindingWindow,
  resolveBrowserSpeakerName,
  resolveSingleRemoteParticipantName,
} from './browser-speaker-attribution.util';
import { splitConsecutiveDiarizedWords } from './realtime-transcription.util';

const timeline = [
  { observedAt: 1_000, displayName: 'Alice' },
  { observedAt: 2_000, displayName: 'Bob' },
  { observedAt: 3_000, displayName: null },
];

describe('browser speaker interval attribution', () => {
  it('scopes unbound observations to the current capture occurrence', () => {
    const window = browserSpeakerBindingWindow({
      requestedAt: new Date('2026-07-24T10:00:00.000Z'),
      startedAt: new Date('2026-07-24T10:00:10.000Z'),
      endedAt: new Date('2026-07-24T11:00:00.000Z'),
      now: new Date('2026-07-24T11:00:05.000Z'),
    });

    expect(window).toEqual({
      from: new Date('2026-07-24T09:58:10.000Z'),
      to: new Date('2026-07-24T11:02:00.000Z'),
    });
    expect(new Date('2026-07-24T09:00:00.000Z') < window.from).toBe(true);
  });

  it('returns the name with sufficient overlap', () => {
    expect(resolveBrowserSpeakerName(timeline, 1_100, 1_900)).toBe('Alice');
    expect(resolveBrowserSpeakerName(timeline, 2_100, 2_800)).toBe('Bob');
  });

  it('preserves the diarization label when evidence is tied, short, or cleared', () => {
    expect(resolveBrowserSpeakerName(timeline, 1_800, 2_200)).toBeNull();
    expect(resolveBrowserSpeakerName(timeline, 1_900, 2_100)).toBeNull();
    expect(resolveBrowserSpeakerName(timeline, 3_100, 3_900)).toBeNull();
  });

  it('accepts Deepgram epoch seconds while observations remain epoch milliseconds', () => {
    const epochTimeline = [
      { observedAt: 1_750_000_000_000, displayName: 'Alice' },
      { observedAt: 1_750_000_002_000, displayName: null },
    ];
    expect(resolveBrowserSpeakerName(epochTimeline, 1_750_000_000.25, 1_750_000_001.25)).toBe(
      'Alice',
    );
  });

  it('uses the latest one-person remote roster only when attribution is unambiguous', () => {
    const snapshots = [
      {
        observedAt: 1_750_000_000_000,
        participantNames: ['Sadi Ghaffari', 'Collabute Notetaker'],
      },
    ];
    expect(
      resolveSingleRemoteParticipantName(snapshots, 1_750_000_120_000, 1_750_000_121_000),
    ).toBe('Sadi Ghaffari');
    expect(
      resolveSingleRemoteParticipantName(
        [
          {
            observedAt: 1_750_000_000_000,
            participantNames: ['Sadi Ghaffari', 'Alice Chen'],
          },
        ],
        1_750_000_120_000,
        1_750_000_121_000,
      ),
    ).toBeNull();
  });
});

describe('Deepgram word-level speaker grouping', () => {
  it('splits a final result at the nearest speaker word boundary', () => {
    expect(
      splitConsecutiveDiarizedWords([
        { word: 'Hello', punctuated_word: 'Hello,', start: 1, end: 1.4, speaker: 0 },
        { word: 'Alice', punctuated_word: 'Alice.', start: 1.5, end: 2, speaker: 0 },
        { word: 'Hi', punctuated_word: 'Hi!', start: 2.1, end: 2.4, speaker: 1 },
      ]),
    ).toEqual([
      { text: 'Hello, Alice.', start: 1, end: 2, speaker: 0 },
      { text: 'Hi!', start: 2.1, end: 2.4, speaker: 1 },
    ]);
  });
});
