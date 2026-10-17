import {
  caldavUidFromExternalEventId,
  mapCaldavIcsToChanges,
  type CaldavIcsMappingInput,
} from './caldav-ics.mapper';
import type { NormalizedCalendarChange, NormalizedCalendarEvent } from '../calendar-provider.types';

const CALENDAR_ID = 'cal_abc123';
const WINDOW = {
  start: new Date('2026-10-09T00:00:00.000Z'),
  end: new Date('2026-12-15T00:00:00.000Z'),
};

function map(ics: string, overrides: Partial<CaldavIcsMappingInput> = {}) {
  return mapCaldavIcsToChanges({
    calendarId: CALENDAR_ID,
    ics,
    selfEmails: ['me@icloud.com'],
    window: WINDOW,
    ...overrides,
  });
}

function upserts(changes: NormalizedCalendarChange[]): NormalizedCalendarEvent[] {
  return changes.flatMap((change) => (change.kind === 'upsert' ? [change.event] : []));
}

function ics(body: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Apple Inc.//macOS 15.0//EN',
    body.trim(),
    'END:VCALENDAR',
  ].join('\r\n');
}

describe('mapCaldavIcsToChanges', () => {
  it('maps a timed event with TZID, attendees, organizer and a Zoom link', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:single-1@example.com
DTSTAMP:20261001T120000Z
DTSTART;TZID=Europe/Berlin:20261020T100000
DTEND;TZID=Europe/Berlin:20261020T110000
SUMMARY:Design review
DESCRIPTION:Join: https://acme.zoom.us/j/123456789?pwd=abc.
LOCATION:Room 4
ORGANIZER;CN="Me Myself":mailto:ME@icloud.com
ATTENDEE;CN=Ada;PARTSTAT=ACCEPTED:mailto:ada@example.com
ATTENDEE;CN=Me Myself;PARTSTAT=TENTATIVE:mailto:me@icloud.com
END:VEVENT`),
    );

    expect(result.uids).toEqual(['single-1@example.com']);
    expect(result.changes).toHaveLength(1);
    const [event] = upserts(result.changes);
    expect(event).toEqual(
      expect.objectContaining({
        externalEventId: `${CALENDAR_ID}:single-1@example.com`,
        externalCalendarId: CALENDAR_ID,
        title: 'Design review',
        location: 'Room 4',
        meetingUrl: 'https://acme.zoom.us/j/123456789?pwd=abc',
        organizerEmail: 'me@icloud.com',
        organizerDisplayName: 'Me Myself',
        organizerIsSelf: true,
        selfAttendeeEmail: 'me@icloud.com',
        selfResponseStatus: 'tentative',
        attendees: ['ada@example.com', 'me@icloud.com'],
        eventStatus: 'confirmed',
        recurrence: { recurringEventId: null, originalStartTime: null, recurrenceRule: null },
      }),
    );
    // 10:00 CEST (UTC+2) on 2026-10-20.
    expect(event.startTime.toISOString()).toBe('2026-10-20T08:00:00.000Z');
    expect(event.endTime.toISOString()).toBe('2026-10-20T09:00:00.000Z');
    expect(event.attendeeProfiles).toEqual([
      { email: 'ada@example.com', displayName: 'Ada', avatarUrl: null },
      { email: 'me@icloud.com', displayName: 'Me Myself', avatarUrl: null },
    ]);
  });

  it('stores all-day events at UTC midnight like Google date values', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:allday-1
DTSTART;VALUE=DATE:20261021
DTEND;VALUE=DATE:20261023
SUMMARY:Offsite
END:VEVENT`),
    );
    const [event] = upserts(result.changes);
    expect(event.startTime.toISOString()).toBe('2026-10-21T00:00:00.000Z');
    expect(event.endTime.toISOString()).toBe('2026-10-23T00:00:00.000Z');
    expect(event.organizerIsSelf).toBe(true);
    expect(event.meetingUrl).toBeNull();
  });

  it('defaults an all-day event without DTEND to one day and untitled events to "(No title)"', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:allday-2
DTSTART;VALUE=DATE:20261101
END:VEVENT`),
    );
    const [event] = upserts(result.changes);
    expect(event.title).toBe('(No title)');
    expect(event.endTime.toISOString()).toBe('2026-11-02T00:00:00.000Z');
  });

  it('expands recurrences with EXDATE, moved and cancelled overrides', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:weekly-1
DTSTART;TZID=America/New_York:20261020T090000
DTEND;TZID=America/New_York:20261020T093000
RRULE:FREQ=WEEKLY;COUNT=6
EXDATE;TZID=America/New_York:20261027T090000
SUMMARY:Standup
URL:https://meet.google.com/abc-defg-hij
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
RECURRENCE-ID;TZID=America/New_York:20261103T090000
DTSTART;TZID=America/New_York:20261103T110000
DTEND;TZID=America/New_York:20261103T113000
SUMMARY:Standup (moved)
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
RECURRENCE-ID;TZID=America/New_York:20261110T090000
DTSTART;TZID=America/New_York:20261110T090000
DTEND;TZID=America/New_York:20261110T093000
STATUS:CANCELLED
SUMMARY:Standup
END:VEVENT`),
    );

    const series = `${CALENDAR_ID}:weekly-1`;
    const events = upserts(result.changes);
    const cancels = result.changes.filter((change) => change.kind === 'cancel');

    // 6 slots - 1 EXDATE - 1 cancelled = 4 live occurrences.
    expect(events.map((event) => event.externalEventId)).toEqual([
      `${series}:2026-10-20T13:00:00.000Z`,
      `${series}:2026-11-03T14:00:00.000Z`,
      `${series}:2026-11-17T14:00:00.000Z`,
      `${series}:2026-11-24T14:00:00.000Z`,
    ]);
    expect(cancels).toEqual([
      { kind: 'cancel', externalEventId: `${series}:2026-11-10T14:00:00.000Z` },
    ]);

    const moved = events[1];
    expect(moved.title).toBe('Standup (moved)');
    // The override keeps the series' original-slot identity, but its own times.
    expect(moved.startTime.toISOString()).toBe('2026-11-03T16:00:00.000Z');
    expect(moved.recurrence).toEqual({
      recurringEventId: series,
      originalStartTime: new Date('2026-11-03T14:00:00.000Z'),
      recurrenceRule: 'RRULE:FREQ=WEEKLY;COUNT=6',
    });
    // The master's URL property is the meeting link; the override has none.
    expect(events[0].meetingUrl).toBe('https://meet.google.com/abc-defg-hij');
    // EDT -> EST across the DST change keeps 09:00 wall-clock time.
    expect(events[2].startTime.toISOString()).toBe('2026-11-17T14:00:00.000Z');
  });

  it('only emits occurrences inside the sync window', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:daily-old
DTSTART:20200101T150000Z
DTEND:20200101T153000Z
RRULE:FREQ=DAILY
SUMMARY:Daily since 2020
END:VEVENT`),
      {
        window: { start: new Date('2026-10-14T00:00:00Z'), end: new Date('2026-10-17T00:00:00Z') },
      },
    );
    expect(upserts(result.changes).map((event) => event.startTime.toISOString())).toEqual([
      '2026-10-14T15:00:00.000Z',
      '2026-10-15T15:00:00.000Z',
      '2026-10-16T15:00:00.000Z',
    ]);
  });

  it('turns a cancelled single event into a cancellation', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:cancelled-1
DTSTART:20261020T150000Z
DTEND:20261020T160000Z
STATUS:CANCELLED
SUMMARY:Cancelled sync
END:VEVENT`),
    );
    expect(result.changes).toEqual([
      { kind: 'cancel', externalEventId: `${CALENDAR_ID}:cancelled-1` },
    ]);
  });

  it('cancels every in-window occurrence of a cancelled series', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:cancelled-series
DTSTART:20261020T150000Z
DTEND:20261020T160000Z
RRULE:FREQ=WEEKLY;COUNT=2
STATUS:CANCELLED
END:VEVENT`),
    );
    expect(result.changes).toEqual([
      {
        kind: 'cancel',
        externalEventId: `${CALENDAR_ID}:cancelled-series:2026-10-20T15:00:00.000Z`,
      },
      {
        kind: 'cancel',
        externalEventId: `${CALENDAR_ID}:cancelled-series:2026-10-27T15:00:00.000Z`,
      },
    ]);
  });

  it('honours a custom VTIMEZONE definition', () => {
    const result = map(
      ics(`
BEGIN:VTIMEZONE
TZID:Custom Plus Three
BEGIN:STANDARD
DTSTART:19700101T000000
TZOFFSETFROM:+0300
TZOFFSETTO:+0300
TZNAME:P3
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:custom-tz
DTSTART;TZID=Custom Plus Three:20261020T120000
DTEND;TZID=Custom Plus Three:20261020T130000
SUMMARY:Custom zone
X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/19%3ameeting_x
END:VEVENT`),
    );
    const [event] = upserts(result.changes);
    expect(event.startTime.toISOString()).toBe('2026-10-20T09:00:00.000Z');
    expect(event.meetingUrl).toBe('https://teams.microsoft.com/l/meetup-join/19%3ameeting_x');
  });

  it('interprets floating times in the calendar timezone', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:floating
DTSTART:20261020T100000
DTEND:20261020T110000
SUMMARY:Floating
END:VEVENT`),
      { calendarTimezone: 'Asia/Tokyo' },
    );
    const [event] = upserts(result.changes);
    expect(event.startTime.toISOString()).toBe('2026-10-20T01:00:00.000Z');
  });

  it('maps attendee-only instances without the parent series', () => {
    const result = map(
      ics(`
BEGIN:VEVENT
UID:orphan-instance
RECURRENCE-ID:20261021T150000Z
DTSTART:20261021T150000Z
DTEND:20261021T160000Z
SUMMARY:One instance
ORGANIZER:mailto:boss@example.com
ATTENDEE;PARTSTAT=DECLINED:mailto:me@icloud.com
END:VEVENT`),
    );
    const [event] = upserts(result.changes);
    expect(event.externalEventId).toBe(`${CALENDAR_ID}:orphan-instance:2026-10-21T15:00:00.000Z`);
    expect(event.organizerIsSelf).toBe(false);
    expect(event.selfResponseStatus).toBe('declined');
  });
});

describe('caldavUidFromExternalEventId', () => {
  it('extracts the UID for single events and occurrences', () => {
    expect(caldavUidFromExternalEventId(`${CALENDAR_ID}:abc@x.com`, CALENDAR_ID)).toBe('abc@x.com');
    expect(
      caldavUidFromExternalEventId(
        `${CALENDAR_ID}:abc@x.com:2026-10-20T13:00:00.000Z`,
        CALENDAR_ID,
      ),
    ).toBe('abc@x.com');
    expect(caldavUidFromExternalEventId('other:abc', CALENDAR_ID)).toBeNull();
    expect(caldavUidFromExternalEventId(`${CALENDAR_ID}:abc`)).toBe('abc');
  });
});
