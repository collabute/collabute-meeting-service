import ICAL from 'ical.js';
import { resolveIanaTimeZone, timeZoneOffsetMinutes, utcToWallClock } from './zoned-time';

type IcalComponent = InstanceType<typeof ICAL.Component>;

const PRODID = '-//Collabute//Calendar//EN';

export interface CaldavPerson {
  email: string;
  name?: string | null;
}

export interface CaldavEventDraft {
  uid: string;
  title: string;
  start: Date;
  end: Date;
  /** IANA zone for DTSTART/DTEND. UTC when absent or unknown. */
  timeZone?: string | null;
  description?: string | null;
  location?: string | null;
  /** Written only when there are attendees, so invites go out from this address. */
  organizer?: CaldavPerson | null;
  attendees?: CaldavPerson[];
  now?: Date;
}

export interface CaldavEventChanges {
  title?: string;
  start?: Date;
  end?: Date;
  timeZone?: string | null;
  description?: string | null;
  location?: string | null;
  attendees?: CaldavPerson[];
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0');
  const mins = String(absolute % 60).padStart(2, '0');
  return `${sign}${hours}${mins}`;
}

/**
 * A single-offset VTIMEZONE for the zone at the event's start. Clients map
 * IANA TZIDs to their own rules; the definition keeps the object RFC 5545
 * valid for servers that require one.
 */
function ensureTimezone(root: IcalComponent, timeZone: string, at: Date): void {
  const exists = root
    .getAllSubcomponents('vtimezone')
    .some((component) => component.getFirstPropertyValue('tzid') === timeZone);
  if (exists) return;
  const offset = formatOffset(timeZoneOffsetMinutes(timeZone, at));
  const vtimezone = new ICAL.Component(
    ICAL.parse(
      [
        'BEGIN:VTIMEZONE',
        `TZID:${timeZone}`,
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        `TZOFFSETFROM:${offset}`,
        `TZOFFSETTO:${offset}`,
        'END:STANDARD',
        'END:VTIMEZONE',
      ].join('\r\n'),
    ),
  );
  // VTIMEZONE must precede the components that reference it.
  const events = root.getAllSubcomponents('vevent');
  for (const event of events) root.removeSubcomponent(event);
  root.addSubcomponent(vtimezone);
  for (const event of events) root.addSubcomponent(event);
}

function setDateTime(
  root: IcalComponent,
  vevent: IcalComponent,
  name: 'dtstart' | 'dtend',
  value: Date,
  timeZone: string | null,
): void {
  vevent.removeAllProperties(name);
  const property = new ICAL.Property(name);
  if (timeZone) {
    const wall = utcToWallClock(value, timeZone);
    property.setParameter('tzid', timeZone);
    property.setValue(ICAL.Time.fromData({ ...wall, isDate: false }));
    ensureTimezone(root, timeZone, value);
  } else {
    property.setValue(ICAL.Time.fromJSDate(value, true));
  }
  vevent.addProperty(property);
}

function setText(vevent: IcalComponent, name: string, value: string | null | undefined): void {
  vevent.removeAllProperties(name);
  const text = value?.trim();
  if (text) vevent.addPropertyWithValue(name, text);
}

function personProperty(
  name: 'organizer' | 'attendee',
  person: CaldavPerson,
): InstanceType<typeof ICAL.Property> {
  const property = new ICAL.Property(name);
  property.setValue(`mailto:${person.email.trim().toLowerCase()}`);
  if (person.name?.trim()) property.setParameter('cn', person.name.trim());
  if (name === 'attendee') {
    property.setParameter('role', 'REQ-PARTICIPANT');
    property.setParameter('partstat', 'NEEDS-ACTION');
    property.setParameter('rsvp', 'TRUE');
  }
  return property;
}

function setPeople(
  vevent: IcalComponent,
  attendees: CaldavPerson[],
  organizer: CaldavPerson | null | undefined,
): void {
  vevent.removeAllProperties('attendee');
  const seen = new Set<string>();
  for (const attendee of attendees) {
    const email = attendee.email.trim().toLowerCase();
    if (!email.includes('@') || seen.has(email)) continue;
    seen.add(email);
    vevent.addProperty(personProperty('attendee', attendee));
  }
  if (seen.size > 0 && organizer?.email.includes('@') && !vevent.hasProperty('organizer')) {
    vevent.addProperty(personProperty('organizer', organizer));
  }
}

function stamp(vevent: IcalComponent, now: Date): void {
  vevent.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(now, true));
  vevent.updatePropertyWithValue('last-modified', ICAL.Time.fromJSDate(now, true));
}

/** Builds a new single-event VCALENDAR for a CalDAV PUT. */
export function buildCaldavEventIcs(draft: CaldavEventDraft): string {
  const now = draft.now ?? new Date();
  const timeZone = resolveIanaTimeZone(draft.timeZone);
  const root = new ICAL.Component('vcalendar');
  root.updatePropertyWithValue('prodid', PRODID);
  root.updatePropertyWithValue('version', '2.0');
  root.updatePropertyWithValue('calscale', 'GREGORIAN');

  const vevent = new ICAL.Component('vevent');
  vevent.updatePropertyWithValue('uid', draft.uid);
  root.addSubcomponent(vevent);
  stamp(vevent, now);
  vevent.updatePropertyWithValue('created', ICAL.Time.fromJSDate(now, true));
  vevent.updatePropertyWithValue('sequence', 0);
  setText(vevent, 'summary', draft.title);
  setText(vevent, 'description', draft.description);
  setText(vevent, 'location', draft.location);
  setDateTime(root, vevent, 'dtstart', draft.start, timeZone);
  setDateTime(root, vevent, 'dtend', draft.end, timeZone);
  setPeople(vevent, draft.attendees ?? [], draft.organizer);
  return root.toString();
}

export class CaldavEventNotFoundInObjectError extends Error {
  constructor() {
    super('The event was not found in its CalDAV calendar object');
    this.name = 'CaldavEventNotFoundInObjectError';
  }
}

/**
 * Applies changes to the master VEVENT of an existing calendar object,
 * keeping every property the user did not change (alarms, recurrence,
 * overrides, vendor X- properties) and bumping SEQUENCE.
 */
export function applyCaldavEventChanges(
  ics: string,
  uid: string,
  changes: CaldavEventChanges,
  options: { organizer?: CaldavPerson | null; now?: Date } = {},
): string {
  const root = new ICAL.Component(ICAL.parse(ics));
  const vevent = root
    .getAllSubcomponents('vevent')
    .find(
      (component) =>
        component.getFirstPropertyValue('uid') === uid && !component.hasProperty('recurrence-id'),
    );
  if (!vevent) throw new CaldavEventNotFoundInObjectError();

  if (changes.title !== undefined) setText(vevent, 'summary', changes.title);
  if (changes.description !== undefined) setText(vevent, 'description', changes.description);
  if (changes.location !== undefined) setText(vevent, 'location', changes.location);
  if (changes.start || changes.end) {
    const timeZone = resolveIanaTimeZone(changes.timeZone);
    if (changes.start) setDateTime(root, vevent, 'dtstart', changes.start, timeZone);
    if (changes.end) {
      vevent.removeAllProperties('duration');
      setDateTime(root, vevent, 'dtend', changes.end, timeZone);
    }
  }
  if (changes.attendees !== undefined) {
    setPeople(vevent, changes.attendees, options.organizer);
  }

  const sequence = Number(vevent.getFirstPropertyValue('sequence') ?? 0);
  vevent.updatePropertyWithValue('sequence', Number.isFinite(sequence) ? sequence + 1 : 1);
  stamp(vevent, options.now ?? new Date());
  return root.toString();
}

/** Whether the object's master event repeats (RRULE or RDATE). */
export function caldavObjectIsRecurring(ics: string, uid: string): boolean {
  const root = new ICAL.Component(ICAL.parse(ics));
  const master = root
    .getAllSubcomponents('vevent')
    .find(
      (component) =>
        component.getFirstPropertyValue('uid') === uid && !component.hasProperty('recurrence-id'),
    );
  return Boolean(master && (master.hasProperty('rrule') || master.hasProperty('rdate')));
}
