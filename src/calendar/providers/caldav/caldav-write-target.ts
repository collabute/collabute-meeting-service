import type { CalendarEvent } from '../../../database';

export interface WritableCaldavCalendar {
  id: string;
  accountId: string;
  name: string;
  isDefaultForWrites: boolean;
  timezone: string | null;
}

export type CalendarWriteSelection =
  | { ok: true; provider: 'outlook' }
  | { ok: true; provider: 'caldav'; calendar: WritableCaldavCalendar }
  | {
      ok: false;
      reason:
        | 'not_connected'
        | 'provider_not_connected'
        | 'google_read_only'
        | 'calendar_not_found'
        | 'ambiguous_calendar';
      message: string;
      calendars?: string[];
    };

const CALDAV_ALIASES = new Set([
  'caldav',
  'icloud',
  'apple',
  'fastmail',
  'nextcloud',
  'yahoo',
  'zoho',
]);
const OUTLOOK_ALIASES = new Set(['outlook', 'microsoft', 'office365', 'office 365', 'exchange']);
const GOOGLE_ALIASES = new Set(['google', 'gmail', 'google calendar']);

function normalizeProvider(
  value: string | null | undefined,
): 'outlook' | 'caldav' | 'google' | null {
  const key = value?.trim().toLowerCase();
  if (!key) return null;
  if (CALDAV_ALIASES.has(key)) return 'caldav';
  if (OUTLOOK_ALIASES.has(key)) return 'outlook';
  if (GOOGLE_ALIASES.has(key)) return 'google';
  return null;
}

function findCalendarByName(
  calendars: WritableCaldavCalendar[],
  name: string,
): WritableCaldavCalendar | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  return (
    calendars.find((calendar) => calendar.name.trim().toLowerCase() === wanted) ??
    calendars.find((calendar) => calendar.name.trim().toLowerCase().includes(wanted)) ??
    null
  );
}

function pickCaldavCalendar(calendars: WritableCaldavCalendar[]): CalendarWriteSelection {
  const target =
    calendars.find((calendar) => calendar.isDefaultForWrites) ??
    (calendars.length === 1 ? calendars[0] : null);
  if (target) return { ok: true, provider: 'caldav', calendar: target };
  return {
    ok: false,
    reason: 'ambiguous_calendar',
    message: `Which calendar should I use? ${calendars.map((calendar) => calendar.name).join(', ')}.`,
    calendars: calendars.map((calendar) => calendar.name),
  };
}

/**
 * Chooses where a new event goes. An explicit provider or calendar name wins;
 * otherwise Outlook keeps its existing precedence and CalDAV is the fallback.
 * Google Calendar stays read-only.
 */
export function selectCalendarWriteTarget(input: {
  requestedProvider?: string | null;
  calendarName?: string | null;
  outlookConnected: boolean;
  caldavCalendars: WritableCaldavCalendar[];
}): CalendarWriteSelection {
  const requested = normalizeProvider(input.requestedProvider);
  const calendars = input.caldavCalendars;

  if (requested === 'google') {
    return {
      ok: false,
      reason: 'google_read_only',
      message:
        'Google Calendar is connected read-only, so I can’t add events there. I can use another connected calendar instead.',
    };
  }

  if (input.calendarName?.trim() && requested !== 'outlook') {
    const named = findCalendarByName(calendars, input.calendarName);
    if (named) return { ok: true, provider: 'caldav', calendar: named };
    if (requested === 'caldav' || (!input.outlookConnected && calendars.length > 0)) {
      return {
        ok: false,
        reason: 'calendar_not_found',
        message: `I couldn’t find a writable calendar named "${input.calendarName.trim()}". Available: ${calendars.map((calendar) => calendar.name).join(', ') || 'none'}.`,
        calendars: calendars.map((calendar) => calendar.name),
      };
    }
  }

  if (requested === 'outlook') {
    return input.outlookConnected
      ? { ok: true, provider: 'outlook' }
      : {
          ok: false,
          reason: 'provider_not_connected',
          message: 'Outlook Calendar isn’t connected.',
        };
  }

  if (requested === 'caldav') {
    return calendars.length > 0
      ? pickCaldavCalendar(calendars)
      : {
          ok: false,
          reason: 'provider_not_connected',
          message: 'No writable CalDAV calendar (iCloud, Fastmail, Nextcloud…) is connected.',
        };
  }

  if (input.outlookConnected) return { ok: true, provider: 'outlook' };
  if (calendars.length > 0) return pickCaldavCalendar(calendars);
  return {
    ok: false,
    reason: 'not_connected',
    message: 'No calendar that supports adding events is connected.',
  };
}

/**
 * CalDAV edits are limited to a single non-recurring event or a whole
 * series' basic fields. Returns a user-facing refusal, or null when allowed.
 */
export function caldavEditRefusal(
  event: Pick<CalendarEvent, 'recurringEventId'>,
  input: { changesTime: boolean; applyToSeries: boolean; deleting?: boolean },
): string | null {
  if (!event.recurringEventId) return null;
  if (!input.applyToSeries) {
    return input.deleting
      ? 'This is one occurrence of a repeating event. I can only delete the whole series, not a single occurrence. Ask me to delete the series if that’s what you want.'
      : 'This is one occurrence of a repeating event. I can’t change a single occurrence, but I can update the whole series’ title, description, location or attendees.';
  }
  if (input.changesTime) {
    return 'I can’t move a repeating series. I can update the series’ title, description, location or attendees.';
  }
  return null;
}
