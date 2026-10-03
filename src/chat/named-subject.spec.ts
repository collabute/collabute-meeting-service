import { meetingMatchesNamedSubject, omitUnrelatedMeetingBrief } from './named-subject';

describe('meetingMatchesNamedSubject', () => {
  it('rejects a different meeting when the user named Antler', () => {
    expect(
      meetingMatchesNamedSubject('Prep me for Antler', 'ESOP Cap Table Guidance'),
    ).toBe(false);
  });

  it('accepts another meeting that shares the Antler subject', () => {
    expect(
      meetingMatchesNamedSubject('Prep me for Antler', 'Antler MENAP intro'),
    ).toBe(true);
  });

  it('ignores the user name when the quoted event is Antler', () => {
    const message = 'Prep me for "Behrooz Evans and Antler in MENAP" (Mon, Oct 5 at 2:00 PM).';

    expect(
      meetingMatchesNamedSubject(message, 'ESOP Cap Table Guidance', 'Behrooz Evans'),
    ).toBe(false);
    expect(
      meetingMatchesNamedSubject(message, 'Antler partner sync', 'Behrooz Evans'),
    ).toBe(true);
  });

  it('does not bind a recap that never names one event', () => {
    expect(
      meetingMatchesNamedSubject('Summarize my recent meetings', 'ESOP Cap Table Guidance'),
    ).toBeNull();
  });
});

describe('omitUnrelatedMeetingBrief', () => {
  it('drops the brief and marks a mismatched summary', () => {
    const result = omitUnrelatedMeetingBrief(
      {
        type: 'meeting_summary',
        meeting: {
          id: 'esop',
          title: 'ESOP Cap Table Guidance',
          brief: 'Aim for 15-20% ESOP.',
        },
      },
      'Prep me for Antler',
    );

    expect(result.matchedSubject).toBe(false);
    expect(result.meeting).toEqual({
      id: 'esop',
      title: 'ESOP Cap Table Guidance',
    });
  });

  it('keeps the brief when the meeting matches the named event', () => {
    const result = omitUnrelatedMeetingBrief(
      {
        type: 'meeting_summary',
        meeting: {
          id: 'antler',
          title: 'Antler MENAP intro',
          brief: 'Discuss the program terms.',
        },
      },
      'Prep me for Antler',
    );

    expect(result.matchedSubject).toBeUndefined();
    expect(result.meeting).toMatchObject({ brief: 'Discuss the program terms.' });
  });
});
