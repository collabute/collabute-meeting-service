import {
  buildSpeakerNamingContext,
  firstName,
  resolveSharedSpeakerName,
  type SpeakerNamingContext,
} from './shared-speaker-names';

const emptyContext: SpeakerNamingContext = {
  ownerFirstName: null,
  participantNamesByUserId: new Map(),
  externalCounterpartName: null,
};

describe('resolveSharedSpeakerName', () => {
  const context: SpeakerNamingContext = {
    ownerFirstName: 'Sam',
    participantNamesByUserId: new Map([['user-2', 'Ava Johnson']]),
    externalCounterpartName: null,
  };

  it('keeps an existing display name, trimmed', () => {
    expect(
      resolveSharedSpeakerName(
        { speakerLabel: 'them-0', speakerId: 'user-2', speakerDisplayName: '  Priya  ' },
        context,
      ),
    ).toBe('Priya');
  });

  it('ignores a blank display name', () => {
    expect(
      resolveSharedSpeakerName({ speakerLabel: 'them-1', speakerDisplayName: '   ' }, context),
    ).toBe('Speaker 2');
  });

  it('uses the participant matched by speakerId', () => {
    expect(resolveSharedSpeakerName({ speakerLabel: 'them-0', speakerId: 'user-2' }, context)).toBe(
      'Ava Johnson',
    );
  });

  it('names `me` after the recorder', () => {
    expect(resolveSharedSpeakerName({ speakerLabel: 'me' }, context)).toBe('Sam');
  });

  it('leaves `me` unset when the recorder has no name', () => {
    expect(resolveSharedSpeakerName({ speakerLabel: 'me' }, emptyContext)).toBeUndefined();
  });

  it('uses the external counterpart for every `them-*` label', () => {
    const oneOnOne = { ...context, externalCounterpartName: 'Lee Park' };
    expect(resolveSharedSpeakerName({ speakerLabel: 'them-0' }, oneOnOne)).toBe('Lee Park');
    expect(resolveSharedSpeakerName({ speakerLabel: 'them-3' }, oneOnOne)).toBe('Lee Park');
  });

  it('numbers `them-N` labels from 1', () => {
    expect(resolveSharedSpeakerName({ speakerLabel: 'them-0' }, emptyContext)).toBe('Speaker 1');
    expect(resolveSharedSpeakerName({ speakerLabel: 'them-4' }, emptyContext)).toBe('Speaker 5');
  });

  it('falls back to "Speaker" for a non-numeric `them-*` label', () => {
    expect(resolveSharedSpeakerName({ speakerLabel: 'them-x' }, emptyContext)).toBe('Speaker');
  });

  it('leaves MEETING_ROOM `room` segments unchanged', () => {
    expect(resolveSharedSpeakerName({ speakerLabel: 'room' }, context)).toBeUndefined();
    expect(
      resolveSharedSpeakerName({ speakerLabel: 'room', speakerDisplayName: 'Jo' }, context),
    ).toBe('Jo');
  });

  it('leaves segments without a label unset', () => {
    expect(resolveSharedSpeakerName({}, context)).toBeUndefined();
  });
});

describe('buildSpeakerNamingContext', () => {
  it('maps matched participants by user id and takes the owner first name', () => {
    const context = buildSpeakerNamingContext({
      ownerName: '  Sam   Rivera ',
      participants: [
        { displayName: 'Sam Rivera', matchedUserId: 'user-1' },
        { displayName: 'Ava Johnson', matchedUserId: 'user-2' },
        { displayName: 'Guest', matchedUserId: null },
      ],
    });

    expect(context.ownerFirstName).toBe('Sam');
    expect([...context.participantNamesByUserId]).toEqual([
      ['user-1', 'Sam Rivera'],
      ['user-2', 'Ava Johnson'],
    ]);
    expect(context.externalCounterpartName).toBeNull();
  });

  it('sets the external counterpart for a two-person meeting with one unmatched participant', () => {
    const context = buildSpeakerNamingContext({
      ownerName: 'Sam Rivera',
      participants: [
        { displayName: 'Sam Rivera', matchedUserId: 'user-1' },
        { displayName: 'Lee Park', matchedUserId: null },
      ],
    });

    expect(context.externalCounterpartName).toBe('Lee Park');
  });

  it('has no external counterpart when both participants are matched', () => {
    const context = buildSpeakerNamingContext({
      ownerName: null,
      participants: [
        { displayName: 'Sam Rivera', matchedUserId: 'user-1' },
        { displayName: 'Ava Johnson', matchedUserId: 'user-2' },
      ],
    });

    expect(context.externalCounterpartName).toBeNull();
    expect(context.ownerFirstName).toBeNull();
  });
});

describe('firstName', () => {
  it('returns the first word or null', () => {
    expect(firstName('Sam Rivera')).toBe('Sam');
    expect(firstName('   ')).toBeNull();
    expect(firstName(null)).toBeNull();
  });
});
