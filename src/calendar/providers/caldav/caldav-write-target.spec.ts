import { caldavEditRefusal, selectCalendarWriteTarget } from './caldav-write-target';

const personal = {
  id: 'cal_personal',
  accountId: 'acc_1',
  name: 'Personal',
  isDefaultForWrites: false,
  timezone: 'Europe/Berlin',
};
const work = { ...personal, id: 'cal_work', name: 'Work', isDefaultForWrites: true };

describe('selectCalendarWriteTarget', () => {
  it('keeps Outlook first when nothing is specified', () => {
    expect(
      selectCalendarWriteTarget({ outlookConnected: true, caldavCalendars: [personal, work] }),
    ).toEqual({ ok: true, provider: 'outlook' });
  });

  it('falls back to the default CalDAV write calendar without Outlook', () => {
    expect(
      selectCalendarWriteTarget({ outlookConnected: false, caldavCalendars: [personal, work] }),
    ).toEqual({ ok: true, provider: 'caldav', calendar: work });
    expect(
      selectCalendarWriteTarget({ outlookConnected: false, caldavCalendars: [personal] }),
    ).toEqual({ ok: true, provider: 'caldav', calendar: personal });
  });

  it('asks which calendar when there are several and no default', () => {
    const result = selectCalendarWriteTarget({
      outlookConnected: false,
      caldavCalendars: [personal, { ...work, isDefaultForWrites: false }],
    });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'ambiguous_calendar',
        calendars: ['Personal', 'Work'],
      }),
    );
  });

  it('respects an explicit provider or calendar name', () => {
    expect(
      selectCalendarWriteTarget({
        requestedProvider: 'iCloud',
        outlookConnected: true,
        caldavCalendars: [personal, work],
      }),
    ).toEqual({ ok: true, provider: 'caldav', calendar: work });
    expect(
      selectCalendarWriteTarget({
        calendarName: 'personal',
        outlookConnected: true,
        caldavCalendars: [personal, work],
      }),
    ).toEqual({ ok: true, provider: 'caldav', calendar: personal });
    expect(
      selectCalendarWriteTarget({
        requestedProvider: 'outlook',
        calendarName: 'Personal',
        outlookConnected: true,
        caldavCalendars: [personal],
      }),
    ).toEqual({ ok: true, provider: 'outlook' });
  });

  it('reports unknown names, missing providers and read-only Google', () => {
    expect(
      selectCalendarWriteTarget({
        requestedProvider: 'caldav',
        calendarName: 'Family',
        outlookConnected: true,
        caldavCalendars: [personal],
      }),
    ).toEqual(expect.objectContaining({ ok: false, reason: 'calendar_not_found' }));
    expect(
      selectCalendarWriteTarget({
        requestedProvider: 'outlook',
        outlookConnected: false,
        caldavCalendars: [personal],
      }),
    ).toEqual(expect.objectContaining({ ok: false, reason: 'provider_not_connected' }));
    expect(
      selectCalendarWriteTarget({
        requestedProvider: 'google',
        outlookConnected: true,
        caldavCalendars: [],
      }),
    ).toEqual(expect.objectContaining({ ok: false, reason: 'google_read_only' }));
    expect(selectCalendarWriteTarget({ outlookConnected: false, caldavCalendars: [] })).toEqual(
      expect.objectContaining({ ok: false, reason: 'not_connected' }),
    );
  });
});

describe('caldavEditRefusal', () => {
  it('allows single events and series basic fields only', () => {
    expect(
      caldavEditRefusal({ recurringEventId: null }, { changesTime: true, applyToSeries: false }),
    ).toBeNull();
    expect(
      caldavEditRefusal({ recurringEventId: 's' }, { changesTime: false, applyToSeries: false }),
    ).toMatch(/single occurrence/);
    expect(
      caldavEditRefusal({ recurringEventId: 's' }, { changesTime: true, applyToSeries: true }),
    ).toMatch(/can’t move a repeating series/);
    expect(
      caldavEditRefusal({ recurringEventId: 's' }, { changesTime: false, applyToSeries: true }),
    ).toBeNull();
    expect(
      caldavEditRefusal(
        { recurringEventId: 's' },
        { changesTime: false, applyToSeries: false, deleting: true },
      ),
    ).toMatch(/only delete the whole series/);
  });
});
