import {
  recallSegmentEpochSeconds,
  resolveRecallSpeakerDisplayName,
} from './recall-browser-speaker-attribution.util';

describe('Recall browser speaker attribution', () => {
  it('uses provider absolute timestamps instead of reconstructing from meeting start', () => {
    expect(
      recallSegmentEpochSeconds(
        {
          startSeconds: 1,
          endSeconds: 2,
          startEpochMs: Date.parse('2026-07-18T07:00:01.000Z'),
          endEpochMs: Date.parse('2026-07-18T07:00:02.000Z'),
        },
        new Date('2026-07-18T06:59:50.000Z'),
      ),
    ).toEqual({
      start: Date.parse('2026-07-18T07:00:01.000Z') / 1000,
      end: Date.parse('2026-07-18T07:00:02.000Z') / 1000,
    });
  });

  it('keeps known provider names but replaces deterministic unknown names', () => {
    expect(
      resolveRecallSpeakerDisplayName(
        { displayName: 'Recall Participant', isUnknown: false },
        'Browser Participant',
      ),
    ).toBe('Recall Participant');
    expect(
      resolveRecallSpeakerDisplayName(
        { displayName: 'Unknown speaker', isUnknown: true },
        'Browser Participant',
      ),
    ).toBe('Browser Participant');
    expect(
      resolveRecallSpeakerDisplayName(
        { displayName: null, isUnknown: false },
        'Browser Participant',
      ),
    ).toBe('Browser Participant');
  });
});
