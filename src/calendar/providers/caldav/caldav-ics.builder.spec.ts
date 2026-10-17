import {
  applyCaldavEventChanges,
  buildCaldavEventIcs,
  caldavObjectIsRecurring,
  CaldavEventNotFoundInObjectError,
} from './caldav-ics.builder';
import { mapCaldavIcsToChanges } from './caldav-ics.mapper';

const NOW = new Date('2026-10-16T09:00:00.000Z');
const WINDOW = { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-12-31T00:00:00Z') };

function unfold(ics: string): string {
  return ics.replace(/\r?\n[ \t]/g, '');
}

function mapFirst(ics: string) {
  const [change] = mapCaldavIcsToChanges({
    calendarId: 'cal_1',
    ics,
    selfEmails: ['me@icloud.com'],
    window: WINDOW,
  }).changes;
  if (change?.kind !== 'upsert') throw new Error('expected an upsert');
  return change.event;
}

describe('buildCaldavEventIcs', () => {
  it('writes UTC times by default and round-trips through the sync mapper', () => {
    const ics = buildCaldavEventIcs({
      uid: 'uid-1@collabute',
      title: 'Planning',
      start: new Date('2026-10-20T15:00:00Z'),
      end: new Date('2026-10-20T15:30:00Z'),
      now: NOW,
    });
    const text = unfold(ics);
    expect(text).toContain('BEGIN:VCALENDAR');
    expect(text).toContain('UID:uid-1@collabute');
    expect(text).toContain('DTSTART:20261020T150000Z');
    expect(text).toContain('DTEND:20261020T153000Z');
    expect(text).toContain('DTSTAMP:20261016T090000Z');
    expect(text).not.toContain('ORGANIZER');
    expect(text).not.toContain('VTIMEZONE');

    const event = mapFirst(ics);
    expect(event.externalEventId).toBe('cal_1:uid-1@collabute');
    expect(event.startTime.toISOString()).toBe('2026-10-20T15:00:00.000Z');
    expect(event.organizerIsSelf).toBe(true);
  });

  it('writes TZID wall-clock times with a matching VTIMEZONE', () => {
    const ics = buildCaldavEventIcs({
      uid: 'uid-2',
      title: 'Berlin sync',
      start: new Date('2026-10-20T08:00:00Z'),
      end: new Date('2026-10-20T09:00:00Z'),
      timeZone: 'Europe/Berlin',
      now: NOW,
    });
    const text = unfold(ics);
    expect(text).toContain('DTSTART;TZID=Europe/Berlin:20261020T100000');
    expect(text).toContain('DTEND;TZID=Europe/Berlin:20261020T110000');
    expect(text).toContain('TZID:Europe/Berlin');
    expect(text).toContain('TZOFFSETTO:+0200');
    expect(text.indexOf('BEGIN:VTIMEZONE')).toBeLessThan(text.indexOf('BEGIN:VEVENT'));
    expect(mapFirst(ics).startTime.toISOString()).toBe('2026-10-20T08:00:00.000Z');
  });

  it('falls back to UTC for an unknown time zone', () => {
    const ics = buildCaldavEventIcs({
      uid: 'uid-3',
      title: 'x',
      start: new Date('2026-10-20T08:00:00Z'),
      end: new Date('2026-10-20T09:00:00Z'),
      timeZone: 'Mars/Olympus',
      now: NOW,
    });
    expect(unfold(ics)).toContain('DTSTART:20261020T080000Z');
  });

  it('escapes text values', () => {
    const ics = buildCaldavEventIcs({
      uid: 'uid-4',
      title: 'Q4; budget, review',
      description: 'Line one\nLine two, with comma; and semicolon \\ slash',
      location: 'Room 1, Floor 2',
      start: new Date('2026-10-20T08:00:00Z'),
      end: new Date('2026-10-20T09:00:00Z'),
      now: NOW,
    });
    const text = unfold(ics);
    expect(text).toContain('SUMMARY:Q4\\; budget\\, review');
    expect(text).toContain(
      'DESCRIPTION:Line one\\nLine two\\, with comma\\; and semicolon \\\\ slash',
    );
    expect(text).toContain('LOCATION:Room 1\\, Floor 2');
    const event = mapFirst(ics);
    expect(event.title).toBe('Q4; budget, review');
    expect(event.description).toBe('Line one\nLine two, with comma; and semicolon \\ slash');
  });

  it('adds attendees and the organizer only when inviting people', () => {
    const ics = buildCaldavEventIcs({
      uid: 'uid-5',
      title: 'Kickoff',
      start: new Date('2026-10-20T08:00:00Z'),
      end: new Date('2026-10-20T09:00:00Z'),
      organizer: { email: 'me@icloud.com', name: 'Me' },
      attendees: [
        { email: 'Ada@Example.com', name: 'Ada Lovelace' },
        { email: 'ada@example.com' },
        { email: 'not-an-email' },
      ],
      now: NOW,
    });
    const text = unfold(ics);
    expect(text).toContain('ORGANIZER;CN=Me:mailto:me@icloud.com');
    expect(text.match(/ATTENDEE/g)).toHaveLength(1);
    expect(text).toMatch(/ATTENDEE;CN=Ada Lovelace;.*:mailto:ada@example.com/);
    const event = mapFirst(ics);
    expect(event.attendees).toEqual(['ada@example.com']);
    expect(event.organizerIsSelf).toBe(true);
  });
});

describe('applyCaldavEventChanges', () => {
  const existing = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Apple Inc.//macOS 15.0//EN',
    'BEGIN:VEVENT',
    'UID:existing-1',
    'DTSTAMP:20261001T000000Z',
    'DTSTART:20261020T150000Z',
    'DURATION:PT30M',
    'SUMMARY:Old title',
    'SEQUENCE:2',
    'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT10M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  it('updates changed fields, keeps the rest and bumps SEQUENCE', () => {
    const updated = applyCaldavEventChanges(
      existing,
      'existing-1',
      {
        title: 'New title',
        start: new Date('2026-10-21T16:00:00Z'),
        end: new Date('2026-10-21T17:00:00Z'),
        attendees: [{ email: 'bob@example.com' }],
      },
      { organizer: { email: 'me@icloud.com' }, now: NOW },
    );
    const text = unfold(updated);
    expect(text).toContain('SUMMARY:New title');
    expect(text).toContain('DTSTART:20261021T160000Z');
    expect(text).toContain('DTEND:20261021T170000Z');
    expect(text).not.toContain('DURATION:PT30M');
    expect(text).toContain('SEQUENCE:3');
    expect(text).toContain('BEGIN:VALARM');
    expect(text).toContain('X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC');
    expect(text).toContain('ORGANIZER:mailto:me@icloud.com');
    expect(text).toContain('mailto:bob@example.com');
  });

  it('clears a text field set to null and throws for an unknown UID', () => {
    const updated = applyCaldavEventChanges(existing, 'existing-1', { title: 'x', location: null });
    expect(unfold(updated)).not.toContain('LOCATION');
    expect(() => applyCaldavEventChanges(existing, 'missing', { title: 'x' })).toThrow(
      CaldavEventNotFoundInObjectError,
    );
  });

  it('detects recurring objects', () => {
    expect(caldavObjectIsRecurring(existing, 'existing-1')).toBe(false);
    expect(
      caldavObjectIsRecurring(
        existing.replace('SUMMARY:Old title', 'SUMMARY:Old title\r\nRRULE:FREQ=WEEKLY'),
        'existing-1',
      ),
    ).toBe(true);
  });
});
