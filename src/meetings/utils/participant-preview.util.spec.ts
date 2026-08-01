import {
  buildAttendeeProfilesByMeetingReference,
  buildParticipantSummary,
  buildParticipantsPreview,
  getAttendeeProfilesForMeeting,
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

  it('counts the union of recorded participants and calendar invitees', () => {
    const result = buildParticipantSummary({
      participants: [
        {
          displayName: 'Behrooz',
          email: 'behrooz@collabute.com',
          matchedUserId: 'user-1',
        },
      ],
      attendeeProfiles: [
        {
          email: 'behrooz@collabute.com',
          displayName: 'Behrooz',
          avatarUrl: 'https://example.com/behrooz.png',
          avatarSource: 'google',
        },
        {
          email: 'alice@example.com',
          displayName: 'Alice',
          avatarUrl: 'https://example.com/alice.png',
          avatarSource: 'google',
        },
        {
          email: 'bob@example.com',
          displayName: 'Bob',
          avatarUrl: null,
          avatarSource: 'fallback',
        },
        {
          email: 'carol@example.com',
          displayName: 'Carol',
          avatarUrl: null,
          avatarSource: 'fallback',
        },
      ],
      participantRowCount: 1,
      previewLimit: 3,
    });

    expect(result.participantCount).toBe(4);
    expect(result.participantsPreview).toHaveLength(3);
    expect(result.participantsPreview.map((participant) => participant.email)).toEqual([
      'behrooz@collabute.com',
      'alice@example.com',
      'bob@example.com',
    ]);
  });

  it('indexes attendee profiles by both internal and provider event IDs without crossing users', () => {
    const lookup = buildAttendeeProfilesByMeetingReference([
      {
        id: 'calendar-row-1',
        externalEventId: 'google-event-1',
        userId: 'user-1',
        attendeeProfiles: [
          {
            email: 'alice@example.com',
            displayName: 'Alice',
            avatarUrl: 'https://example.com/alice.png',
          },
        ],
      },
      {
        id: 'calendar-row-2',
        externalEventId: 'google-event-1',
        userId: 'user-2',
        attendeeProfiles: [
          {
            email: 'bob@example.com',
            displayName: 'Bob',
            avatarUrl: null,
          },
        ],
      },
    ]);

    expect(getAttendeeProfilesForMeeting(lookup, 'user-1', 'calendar-row-1')).toEqual([
      expect.objectContaining({ email: 'alice@example.com' }),
    ]);
    expect(getAttendeeProfilesForMeeting(lookup, 'user-1', 'google-event-1')).toEqual([
      expect.objectContaining({ email: 'alice@example.com' }),
    ]);
    expect(getAttendeeProfilesForMeeting(lookup, 'user-2', 'google-event-1')).toEqual([
      expect.objectContaining({ email: 'bob@example.com' }),
    ]);
  });
});
