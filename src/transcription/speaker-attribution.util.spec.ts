import { buildSpeakerUserMapping, resolveSpeakerUserId } from './speaker-attribution.util';

describe('speaker attribution utils', () => {
  it('maps microphone speech to the meeting creator', () => {
    expect(
      resolveSpeakerUserId('me', {
        createdBy: 'user-self',
        participants: [{ matchedUserId: 'user-self' }, { matchedUserId: 'user-other' }],
      }),
    ).toBe('user-self');
  });

  it('maps all them-* speech to the single matched counterpart in a two-attendee meeting', () => {
    expect(
      resolveSpeakerUserId('them-0', {
        createdBy: 'user-self',
        participants: [{ matchedUserId: 'user-self' }, { matchedUserId: 'user-other' }],
      }),
    ).toBe('user-other');
  });

  it('skips attribution when the counterpart is ambiguous', () => {
    expect(
      resolveSpeakerUserId('them-0', {
        createdBy: 'user-self',
        participants: [
          { matchedUserId: 'user-self' },
          { matchedUserId: 'user-other-1' },
          { matchedUserId: 'user-other-2' },
        ],
      }),
    ).toBeUndefined();
  });

  it('builds a unique speaker-to-user mapping from transcript segments', () => {
    expect(
      buildSpeakerUserMapping([
        { speakerLabel: 'me', speakerId: 'user-self' },
        { speakerLabel: 'me', speakerId: 'user-self' },
        { speakerLabel: 'them-0', speakerId: 'user-other' },
        { speakerLabel: 'them-1', speakerId: null },
      ]),
    ).toEqual([
      { speakerLabel: 'me', userId: 'user-self' },
      { speakerLabel: 'them-0', userId: 'user-other' },
    ]);
  });
});
