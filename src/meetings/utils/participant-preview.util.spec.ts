import {
  buildParticipantsPreview,
  resolveParticipantAvatar,
} from './participant-preview.util';

describe('participant-preview.util', () => {
  it('prefers calendar avatars over org user images', () => {
    const result = buildParticipantsPreview({
      participants: [
        {
          displayName: 'Alice',
          email: 'alice@example.com',
          matchedUserId: 'user-1',
        },
      ],
      attendeeProfiles: [
        {
          email: 'alice@example.com',
          displayName: 'Alice Calendar',
          avatarUrl: 'https://example.com/calendar.png',
          avatarSource: 'google',
        },
      ],
      orgUserAvatars: {
        byEmail: new Map([['alice@example.com', 'https://example.com/org.png']]),
        byUserId: new Map([['user-1', 'https://example.com/org.png']]),
      },
      max: 5,
    });

    expect(result[0]?.avatarUrl).toBe('https://example.com/calendar.png');
  });

  it('falls back to org user image by email when calendar avatar is missing', () => {
    const result = buildParticipantsPreview({
      participants: [
        {
          displayName: 'Alice',
          email: 'alice@example.com',
          matchedUserId: null,
        },
      ],
      attendeeProfiles: [],
      orgUserAvatars: {
        byEmail: new Map([['alice@example.com', 'https://example.com/org.png']]),
        byUserId: new Map(),
      },
      max: 5,
    });

    expect(result[0]?.avatarUrl).toBe('https://example.com/org.png');
    expect(result[0]?.avatarSource).toBe('profile');
  });

  it('falls back to org user image by matchedUserId when email lookup misses', () => {
    const avatar = resolveParticipantAvatar(null, null, 'user-2', {
      byEmail: new Map(),
      byUserId: new Map([['user-2', 'https://example.com/user-2.png']]),
    });

    expect(avatar.avatarUrl).toBe('https://example.com/user-2.png');
    expect(avatar.avatarSource).toBe('profile');
  });
});
