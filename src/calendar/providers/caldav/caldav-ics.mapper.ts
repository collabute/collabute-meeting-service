import ICAL from 'ical.js';
import type { CalendarAttendeeProfile } from '../../calendar.types';
import type { NormalizedCalendarChange, NormalizedCalendarEvent } from '../calendar-provider.types';
import { extractMeetingUrlFromText } from '../meeting-url-extractor';
import { resolveIanaTimeZone, wallClockToUtc } from './zoned-time';

type IcalComponent = InstanceType<typeof ICAL.Component>;
type IcalEvent = InstanceType<typeof ICAL.Event>;
type IcalTime = InstanceType<typeof ICAL.Time>;
type IcalProperty = InstanceType<typeof ICAL.Property>;

const MAX_OCCURRENCE_ITERATIONS = 10_000;
const UNTITLED_EVENT = '(No title)';

const PRIORITY_MEETING_URL_PROPS = [
  'x-google-conference',
  'x-microsoft-skypeteamsmeetingurl',
  'x-microsoft-onlinemeetingexternallink',
  'x-microsoft-onlinemeetingconflink',
];

const PARTSTAT_TO_RESPONSE: Record<string, string> = {
  'needs-action': 'needsAction',
  accepted: 'accepted',
  declined: 'declined',
  tentative: 'tentative',
  delegated: 'delegated',
};

export interface CaldavIcsMappingInput {
  /** caldav_calendars.id */
  calendarId: string;
  ics: string;
  /** Lowercased emails/usernames that identify the connected user. */
  selfEmails: string[];
  window: { start: Date; end: Date };
  /** caldav_calendars.timezone, used for floating times. */
  calendarTimezone?: string | null;
}

export interface CaldavIcsMappingResult {
  /** UIDs present in the object, so callers can reconcile stale occurrences. */
  uids: string[];
  changes: NormalizedCalendarChange[];
}

export function caldavSeriesId(calendarId: string, uid: string): string {
  return `${calendarId}:${uid}`;
}

/** Extracts the iCalendar UID from a caldav externalEventId (`${calendarId}:${UID}[:${occurrence}]`). */
export function caldavUidFromExternalEventId(
  externalEventId: string,
  calendarId?: string | null,
): string | null {
  const prefix = calendarId ? `${calendarId}:` : null;
  let rest: string;
  if (prefix) {
    if (!externalEventId.startsWith(prefix)) return null;
    rest = externalEventId.slice(prefix.length);
  } else {
    const firstColon = externalEventId.indexOf(':');
    if (firstColon < 0) return null;
    rest = externalEventId.slice(firstColon + 1);
  }
  const occurrenceSuffix = rest.match(/:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)$/);
  return occurrenceSuffix ? rest.slice(0, occurrenceSuffix.index) : rest;
}

interface TimeContext {
  tzidHint: string | null;
  calendarTimezone: string | null;
}

function propertyTzid(component: IcalComponent, name: string): string | null {
  const property = component.getFirstProperty(name);
  const tzid = property?.getParameter('tzid');
  return typeof tzid === 'string' ? tzid : Array.isArray(tzid) ? (tzid[0] ?? null) : null;
}

function registerTimezones(root: IcalComponent): void {
  for (const vtimezone of root.getAllSubcomponents('vtimezone')) {
    const tzid = vtimezone.getFirstPropertyValue('tzid');
    if (typeof tzid !== 'string' || !tzid) continue;
    // IANA zones are converted through Intl; only register custom definitions.
    if (resolveIanaTimeZone(tzid)) continue;
    if (!ICAL.TimezoneService.has(tzid)) {
      ICAL.TimezoneService.register(vtimezone);
    }
  }
}

/**
 * Converts an ical.js time to a JS Date. All-day dates map to UTC midnight,
 * matching how Google `date` values are stored.
 */
export function icalTimeToDate(time: IcalTime, context: TimeContext): Date {
  if (time.isDate) {
    return new Date(Date.UTC(time.year, time.month - 1, time.day));
  }
  const zoneId = time.zone?.tzid;
  if (zoneId === 'UTC' || zoneId === 'Z' || zoneId === 'GMT') {
    return time.toJSDate();
  }
  const wall = {
    year: time.year,
    month: time.month,
    day: time.day,
    hour: time.hour,
    minute: time.minute,
    second: time.second,
  };
  if (zoneId && zoneId !== 'floating') {
    const iana = resolveIanaTimeZone(zoneId);
    return iana ? wallClockToUtc(wall, iana) : time.toJSDate();
  }
  const timezoneProp = (time as IcalTime & { timezone?: string }).timezone;
  const iana =
    resolveIanaTimeZone(timezoneProp) ??
    resolveIanaTimeZone(context.tzidHint) ??
    resolveIanaTimeZone(context.calendarTimezone);
  if (iana) return wallClockToUtc(wall, iana);
  return new Date(
    Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second),
  );
}

function textValue(component: IcalComponent, name: string): string | null {
  const value = component.getFirstPropertyValue(name);
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length ? text : null;
}

function mailtoAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const address = trimmed.toLowerCase().startsWith('mailto:') ? trimmed.slice(7) : trimmed;
  return address.includes('@') ? address.trim().toLowerCase() : null;
}

function commonName(property: IcalProperty): string | null {
  const cn = property.getParameter('cn');
  const value = Array.isArray(cn) ? cn[0] : cn;
  return typeof value === 'string' && value.trim() ? value.trim().replace(/^"|"$/g, '') : null;
}

function extractMeetingUrl(component: IcalComponent): string | null {
  const priority = PRIORITY_MEETING_URL_PROPS.map((name) => textValue(component, name));
  const otherXProps = component
    .getAllProperties()
    .filter((property) => property.name.startsWith('x-'))
    .filter((property) => !PRIORITY_MEETING_URL_PROPS.includes(property.name))
    .map((property) => {
      const value = property.getFirstValue();
      return typeof value === 'string' ? value : null;
    });
  return extractMeetingUrlFromText([
    ...priority,
    textValue(component, 'url'),
    textValue(component, 'location'),
    textValue(component, 'description'),
    ...otherXProps,
  ]);
}

interface Identity {
  organizerEmail: string | null;
  organizerDisplayName: string | null;
  organizerIsSelf: boolean;
  selfAttendeeEmail: string | null;
  selfResponseStatus: string | null;
  attendees: string[];
  attendeeProfiles: CalendarAttendeeProfile[];
}

function extractIdentity(component: IcalComponent, selfEmails: Set<string>): Identity {
  const organizerProperty = component.getFirstProperty('organizer');
  const organizerEmail = organizerProperty
    ? mailtoAddress(organizerProperty.getFirstValue())
    : null;
  const attendees: string[] = [];
  const attendeeProfiles: CalendarAttendeeProfile[] = [];
  let selfAttendeeEmail: string | null = null;
  let selfResponseStatus: string | null = null;

  for (const property of component.getAllProperties('attendee')) {
    const email = mailtoAddress(property.getFirstValue());
    if (!email || attendees.includes(email)) continue;
    attendees.push(email);
    attendeeProfiles.push({ email, displayName: commonName(property), avatarUrl: null });
    if (!selfAttendeeEmail && selfEmails.has(email)) {
      selfAttendeeEmail = email;
      const partstat = property.getParameter('partstat');
      const value = (Array.isArray(partstat) ? partstat[0] : partstat)?.toString().toLowerCase();
      selfResponseStatus = value ? (PARTSTAT_TO_RESPONSE[value] ?? value) : null;
    }
  }

  return {
    organizerEmail,
    organizerDisplayName: organizerProperty ? commonName(organizerProperty) : null,
    // Events without an ORGANIZER are personal events owned by the calendar's user.
    organizerIsSelf: organizerEmail ? selfEmails.has(organizerEmail) : true,
    selfAttendeeEmail,
    selfResponseStatus,
    attendees,
    attendeeProfiles,
  };
}

function normalizeStatus(component: IcalComponent): 'cancelled' | string {
  const status = textValue(component, 'status')?.toLowerCase();
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  if (status === 'tentative') return 'tentative';
  return 'confirmed';
}

function overlapsWindow(start: Date, end: Date, window: { start: Date; end: Date }): boolean {
  return end.getTime() >= window.start.getTime() && start.getTime() <= window.end.getTime();
}

function buildEvent(
  component: IcalComponent,
  input: CaldavIcsMappingInput,
  selfEmails: Set<string>,
  externalEventId: string,
  startTime: Date,
  endTime: Date,
  recurrence: NormalizedCalendarEvent['recurrence'],
): NormalizedCalendarEvent {
  return {
    externalEventId,
    externalCalendarId: input.calendarId,
    title: textValue(component, 'summary') ?? UNTITLED_EVENT,
    description: textValue(component, 'description'),
    startTime,
    endTime,
    meetingUrl: extractMeetingUrl(component),
    sourceUrl: null,
    ...extractIdentity(component, selfEmails),
    location: textValue(component, 'location'),
    eventStatus: normalizeStatus(component),
    recurrence,
  };
}

function eventEnd(event: IcalEvent, start: IcalTime): IcalTime {
  if (event.component.hasProperty('dtend') || event.component.hasProperty('duration')) {
    return event.endDate;
  }
  const end = start.clone();
  if (start.isDate) {
    end.adjust(1, 0, 0, 0);
  }
  return end;
}

function toChange(event: NormalizedCalendarEvent): NormalizedCalendarChange {
  return event.eventStatus === 'cancelled'
    ? { kind: 'cancel', externalEventId: event.externalEventId }
    : { kind: 'upsert', event };
}

function mapSeries(
  uid: string,
  master: IcalComponent | null,
  overrides: IcalComponent[],
  input: CaldavIcsMappingInput,
  selfEmails: Set<string>,
): NormalizedCalendarChange[] {
  const seriesId = caldavSeriesId(input.calendarId, uid);
  const calendarTimezone = input.calendarTimezone ?? null;
  const changes: NormalizedCalendarChange[] = [];

  const overrideContext = (component: IcalComponent) => ({
    tzidHint:
      propertyTzid(component, 'dtstart') ?? (master ? propertyTzid(master, 'dtstart') : null),
    calendarTimezone,
  });

  const mapOverride = (component: IcalComponent, recurrenceStart: Date) => {
    const event = new ICAL.Event(component);
    const context = overrideContext(component);
    const start = icalTimeToDate(event.startDate, context);
    const end = icalTimeToDate(eventEnd(event, event.startDate), {
      tzidHint: propertyTzid(component, 'dtend') ?? context.tzidHint,
      calendarTimezone,
    });
    return { event, start, end, recurrenceStart };
  };

  if (!master) {
    // Instances the user was invited to without the parent series.
    for (const component of overrides) {
      const recurrenceIdTime = component.getFirstPropertyValue('recurrence-id') as IcalTime | null;
      if (!recurrenceIdTime) continue;
      const recurrenceStart = icalTimeToDate(recurrenceIdTime, {
        tzidHint: propertyTzid(component, 'recurrence-id'),
        calendarTimezone,
      });
      const { start, end } = mapOverride(component, recurrenceStart);
      if (!overlapsWindow(start, end, input.window)) continue;
      changes.push(
        toChange(
          buildEvent(
            component,
            input,
            selfEmails,
            `${seriesId}:${recurrenceStart.toISOString()}`,
            start,
            end,
            {
              recurringEventId: seriesId,
              originalStartTime: recurrenceStart,
              recurrenceRule: null,
            },
          ),
        ),
      );
    }
    return changes;
  }

  const masterEvent = new ICAL.Event(master, { exceptions: overrides });
  const masterContext: TimeContext = {
    tzidHint: propertyTzid(master, 'dtstart'),
    calendarTimezone,
  };
  const masterCancelled = normalizeStatus(master) === 'cancelled';

  if (!masterEvent.isRecurring()) {
    const start = icalTimeToDate(masterEvent.startDate, masterContext);
    const end = icalTimeToDate(eventEnd(masterEvent, masterEvent.startDate), {
      tzidHint: propertyTzid(master, 'dtend') ?? masterContext.tzidHint,
      calendarTimezone,
    });
    if (masterCancelled) {
      changes.push({ kind: 'cancel', externalEventId: seriesId });
    } else if (overlapsWindow(start, end, input.window)) {
      changes.push(
        toChange(
          buildEvent(master, input, selfEmails, seriesId, start, end, {
            recurringEventId: null,
            originalStartTime: null,
            recurrenceRule: null,
          }),
        ),
      );
    }
    return changes;
  }

  const rrule = master.getFirstPropertyValue('rrule');
  const recurrenceRule = rrule ? `RRULE:${rrule.toString()}` : null;
  const emittedRecurrenceIds = new Set<string>();
  const iterator = masterEvent.iterator();
  const durationMs = Math.max(
    0,
    icalTimeToDate(eventEnd(masterEvent, masterEvent.startDate), masterContext).getTime() -
      icalTimeToDate(masterEvent.startDate, masterContext).getTime(),
  );

  for (let iteration = 0; iteration < MAX_OCCURRENCE_ITERATIONS; iteration++) {
    const next = iterator.next();
    if (!next) break;
    const recurrenceStart = icalTimeToDate(next, masterContext);
    if (recurrenceStart.getTime() > input.window.end.getTime()) break;
    // Without overrides an occurrence keeps its original slot, so slots that
    // ended before the window can be skipped without resolving details.
    if (
      overrides.length === 0 &&
      recurrenceStart.getTime() + durationMs < input.window.start.getTime()
    ) {
      continue;
    }

    const details = masterEvent.getOccurrenceDetails(next);
    const item = details.item;
    const isException = item !== masterEvent;
    const itemComponent = item.component;
    const itemContext: TimeContext = isException ? overrideContext(itemComponent) : masterContext;
    const start = icalTimeToDate(details.startDate, itemContext);
    const end = icalTimeToDate(details.endDate, {
      tzidHint: isException
        ? (propertyTzid(itemComponent, 'dtend') ?? itemContext.tzidHint)
        : (propertyTzid(master, 'dtend') ?? masterContext.tzidHint),
      calendarTimezone,
    });
    const occurrenceId = `${seriesId}:${recurrenceStart.toISOString()}`;
    emittedRecurrenceIds.add(occurrenceId);
    if (!overlapsWindow(start, end, input.window)) continue;

    const occurrence = buildEvent(itemComponent, input, selfEmails, occurrenceId, start, end, {
      recurringEventId: seriesId,
      originalStartTime: recurrenceStart,
      recurrenceRule,
    });
    if (masterCancelled) {
      changes.push({ kind: 'cancel', externalEventId: occurrenceId });
    } else {
      changes.push(toChange(occurrence));
    }
  }

  // Overrides moved into the window from an original slot outside it.
  for (const component of overrides) {
    const recurrenceIdTime = component.getFirstPropertyValue('recurrence-id') as IcalTime | null;
    if (!recurrenceIdTime) continue;
    const recurrenceStart = icalTimeToDate(recurrenceIdTime, {
      tzidHint: propertyTzid(component, 'recurrence-id') ?? masterContext.tzidHint,
      calendarTimezone,
    });
    const occurrenceId = `${seriesId}:${recurrenceStart.toISOString()}`;
    if (emittedRecurrenceIds.has(occurrenceId)) continue;
    const { start, end } = mapOverride(component, recurrenceStart);
    if (!overlapsWindow(start, end, input.window)) continue;
    const occurrence = buildEvent(component, input, selfEmails, occurrenceId, start, end, {
      recurringEventId: seriesId,
      originalStartTime: recurrenceStart,
      recurrenceRule,
    });
    changes.push(
      masterCancelled ? { kind: 'cancel', externalEventId: occurrenceId } : toChange(occurrence),
    );
  }

  return changes;
}

/**
 * Maps one CalDAV calendar object (an iCalendar document) to normalized
 * calendar changes within the sync window. Recurring series are expanded into
 * occurrences; EXDATEs drop occurrences, RECURRENCE-ID overrides replace them,
 * and STATUS:CANCELLED yields cancellations.
 */
export function mapCaldavIcsToChanges(input: CaldavIcsMappingInput): CaldavIcsMappingResult {
  const root = new ICAL.Component(ICAL.parse(input.ics));
  registerTimezones(root);
  const selfEmails = new Set(input.selfEmails.map((email) => email.trim().toLowerCase()));

  const groups = new Map<string, { master: IcalComponent | null; overrides: IcalComponent[] }>();
  for (const vevent of root.getAllSubcomponents('vevent')) {
    const uid = textValue(vevent, 'uid');
    if (!uid) continue;
    const group = groups.get(uid) ?? { master: null, overrides: [] };
    if (vevent.hasProperty('recurrence-id')) {
      group.overrides.push(vevent);
    } else if (!group.master) {
      group.master = vevent;
    }
    groups.set(uid, group);
  }

  const changes: NormalizedCalendarChange[] = [];
  for (const [uid, group] of groups) {
    changes.push(...mapSeries(uid, group.master, group.overrides, input, selfEmails));
  }
  return { uids: Array.from(groups.keys()), changes };
}
