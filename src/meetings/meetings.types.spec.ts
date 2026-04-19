import { QuickStartMeetingSchema } from './meetings.types';

describe('QuickStartMeetingSchema', () => {
  it('preserves additive calendar attendee details with display names', () => {
    const parsed = QuickStartMeetingSchema.parse({
      title: 'Customer sync',
      calendarAttendees: ['owner@example.com', 'guest@example.com'],
      calendarAttendeeDetails: [
        { email: 'owner@example.com', displayName: 'Owner Name', isSelf: true },
        { email: 'guest@example.com', displayName: 'Guest Name', isSelf: false },
      ],
      twoAttendeeSpeakerAttribution: true,
    }) as {
      calendarAttendeeDetails?: Array<{
        email: string;
        displayName?: string;
        isSelf?: boolean;
      }>;
    };

    expect(parsed.calendarAttendeeDetails).toEqual([
      { email: 'owner@example.com', displayName: 'Owner Name', isSelf: true },
      { email: 'guest@example.com', displayName: 'Guest Name', isSelf: false },
    ]);
  });

  it('accepts null display names in additive calendar attendee details', () => {
    const parsed = QuickStartMeetingSchema.parse({
      title: 'Meet - Me and The Beh',
      meetingUrl: 'https://meet.google.com/dqz-ogdb-bfb',
      calendarEventId: 'b9amoz32s1netbab3blz0afv',
      calendarAttendees: ['behrooz@collabute.com', 'kian@collabute.com'],
      calendarAttendeeDetails: [
        { email: 'behrooz@collabute.com', displayName: null, isSelf: false },
        { email: 'kian@collabute.com', displayName: null, isSelf: true },
      ],
      calendarCounterpartEmail: 'behrooz@collabute.com',
      twoAttendeeSpeakerAttribution: true,
    }) as {
      calendarAttendeeDetails?: Array<{
        email: string;
        displayName?: string;
        isSelf?: boolean;
      }>;
    };

    expect(parsed.calendarAttendeeDetails).toEqual([
      { email: 'behrooz@collabute.com', isSelf: false },
      { email: 'kian@collabute.com', isSelf: true },
    ]);
  });
});
