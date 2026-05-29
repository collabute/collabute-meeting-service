import { resolveDominantSpeaker } from './realtime-transcription.util';

describe('resolveDominantSpeaker', () => {
  it('returns the speaker with the most words', () => {
    expect(
      resolveDominantSpeaker([
        { speaker: 0 },
        { speaker: 1 },
        { speaker: 1 },
        { speaker: 0 },
        { speaker: 1 },
      ]),
    ).toBe(1);
  });

  it('returns undefined when no speaker labels are present', () => {
    expect(resolveDominantSpeaker([{}, {}])).toBeUndefined();
  });
});
