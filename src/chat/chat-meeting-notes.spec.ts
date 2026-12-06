import { executeAddMeetingNote } from './chat-meeting-notes';
import type { ChatService } from './chat.service';
import type { UserContext } from './chat.types';

const user: UserContext = {
  userId: 'user_1',
  userName: 'Ada',
  userEmail: 'ada@example.com',
  organizationId: 'org_1',
  organizationName: 'Acme',
  role: 'member',
  permissions: ['meeting:view', 'meeting:create'],
};

const viewer = {
  userId: 'user_1',
  organizationId: 'org_1',
  email: 'ada@example.com',
  role: 'member',
};

const event = {
  id: 'cal_evt_1',
  title: 'Design review',
  startTime: new Date('2026-12-07T15:00:00.000Z'),
  endTime: new Date('2026-12-07T16:00:00.000Z'),
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
};

function harness() {
  const notes = {
    findAccessibleMeeting: jest.fn().mockResolvedValue({ id: 'meeting_1', title: 'Weekly sync' }),
    findCalendarEventForUser: jest.fn().mockResolvedValue(event),
    findMeetingIdByExternalId: jest.fn().mockResolvedValue(null),
    appendNote: jest
      .fn()
      .mockResolvedValue({ content: 'old\n\nBring the Q3 numbers', updatedAt: 'x' }),
  };
  const meetingsService = {
    create: jest.fn().mockResolvedValue({ id: 'meeting_new', title: 'Design review' }),
  };
  const logger = { error: jest.fn() };
  const svc = { meetingUserNotes: notes, meetingsService, logger } as unknown as ChatService;
  return { svc, notes, meetingsService, logger };
}

describe('executeAddMeetingNote', () => {
  it('appends to an accessible meeting by meetingId', async () => {
    const { svc, notes, meetingsService } = harness();

    await expect(
      executeAddMeetingNote(svc, user, { meetingId: 'meeting_1', text: '  Bring the Q3 numbers ' }),
    ).resolves.toEqual({
      ok: true,
      meetingId: 'meeting_1',
      title: 'Weekly sync',
      noteLength: 'old\n\nBring the Q3 numbers'.length,
    });
    expect(notes.findAccessibleMeeting).toHaveBeenCalledWith(viewer, 'meeting_1');
    expect(notes.appendNote).toHaveBeenCalledWith(
      'org_1',
      'user_1',
      'meeting_1',
      'Bring the Q3 numbers',
    );
    expect(meetingsService.create).not.toHaveBeenCalled();
  });

  it('refuses a meeting the user cannot open (other org) without writing', async () => {
    const { svc, notes } = harness();
    notes.findAccessibleMeeting.mockResolvedValue(null);

    await expect(
      executeAddMeetingNote(svc, user, { meetingId: 'foreign', text: 'hi' }),
    ).resolves.toEqual({ ok: false, error: expect.stringContaining('No meeting') });
    expect(notes.appendNote).not.toHaveBeenCalled();
  });

  it("uses the event's existing meeting found by externalId", async () => {
    const { svc, notes, meetingsService } = harness();
    notes.findMeetingIdByExternalId.mockResolvedValue('meeting_1');

    await expect(
      executeAddMeetingNote(svc, user, { calendarEventId: 'cal_evt_1', text: 'Ask about pricing' }),
    ).resolves.toMatchObject({ ok: true, meetingId: 'meeting_1', title: 'Weekly sync' });
    expect(notes.findCalendarEventForUser).toHaveBeenCalledWith('user_1', 'cal_evt_1');
    expect(notes.findMeetingIdByExternalId).toHaveBeenCalledWith('org_1', 'cal_evt_1');
    expect(notes.findAccessibleMeeting).toHaveBeenCalledWith(viewer, 'meeting_1');
    expect(meetingsService.create).not.toHaveBeenCalled();
    expect(notes.appendNote).toHaveBeenCalledWith(
      'org_1',
      'user_1',
      'meeting_1',
      'Ask about pricing',
    );
  });

  it('creates the meeting the way the desktop does when the event has none', async () => {
    const { svc, notes, meetingsService } = harness();

    await expect(
      executeAddMeetingNote(svc, user, { calendarEventId: 'cal_evt_1', text: 'Ask about pricing' }),
    ).resolves.toMatchObject({ ok: true, meetingId: 'meeting_new', title: 'Design review' });
    expect(meetingsService.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_1', organizationId: 'org_1' }),
      {
        title: 'Design review',
        source: 'GOOGLE_MEET',
        externalId: 'cal_evt_1',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        scheduledStart: event.startTime,
        scheduledEnd: event.endTime,
      },
    );
    expect(notes.appendNote).toHaveBeenCalledWith(
      'org_1',
      'user_1',
      'meeting_new',
      'Ask about pricing',
    );
  });

  it("keeps the synced event's title, times and link over what the model passed", async () => {
    const { svc, meetingsService } = harness();

    await executeAddMeetingNote(svc, user, {
      calendarEventId: 'cal_evt_1',
      text: 'x',
      title: 'Renamed by the model',
      startTime: '2026-12-07T15:30:00.000Z',
      endTime: '2026-12-07T17:00:00.000Z',
      meetingUrl: 'https://zoom.us/j/123',
    });
    expect(meetingsService.create).toHaveBeenCalledWith(expect.anything(), {
      title: 'Design review',
      source: 'GOOGLE_MEET',
      externalId: 'cal_evt_1',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      scheduledStart: event.startTime,
      scheduledEnd: event.endTime,
    });
  });

  it('fills only the fields the event lacks from the model', async () => {
    const { svc, notes, meetingsService } = harness();
    notes.findCalendarEventForUser.mockResolvedValue({ ...event, title: '  ', meetingUrl: null });

    await executeAddMeetingNote(svc, user, {
      calendarEventId: 'cal_evt_1',
      text: 'x',
      title: 'Design review (model)',
      meetingUrl: 'https://zoom.us/j/123',
    });
    expect(meetingsService.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: 'Design review (model)',
        source: 'ZOOM',
        meetingUrl: 'https://zoom.us/j/123',
        scheduledStart: event.startTime,
      }),
    );
  });

  it('tells the model when the notes are full and nothing was added', async () => {
    const { svc, notes } = harness();
    notes.appendNote.mockResolvedValue(null);

    await expect(
      executeAddMeetingNote(svc, user, { meetingId: 'meeting_1', text: 'more' }),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining('notes for this meeting are full'),
    });
  });

  it("won't create a meeting for a user without meeting:create", async () => {
    const { svc, notes, meetingsService } = harness();

    await expect(
      executeAddMeetingNote(
        svc,
        { ...user, permissions: ['meeting:view'] },
        { calendarEventId: 'cal_evt_1', text: 'x' },
      ),
    ).resolves.toEqual({ ok: false, error: expect.stringContaining("can't create meetings") });
    expect(meetingsService.create).not.toHaveBeenCalled();
    expect(notes.appendNote).not.toHaveBeenCalled();
  });

  it("refuses a calendar event that isn't on the user's calendar", async () => {
    const { svc, notes, meetingsService } = harness();
    notes.findCalendarEventForUser.mockResolvedValue(null);

    await expect(
      executeAddMeetingNote(svc, user, { calendarEventId: 'someone_elses', text: 'x' }),
    ).resolves.toEqual({ ok: false, error: expect.stringContaining('No calendar event') });
    expect(meetingsService.create).not.toHaveBeenCalled();
    expect(notes.appendNote).not.toHaveBeenCalled();
  });

  it.each([
    [{ text: 'x' }, 'exactly one'],
    [{ text: 'x', meetingId: 'm', calendarEventId: 'c' }, 'exactly one'],
    [{ meetingId: 'm' }, 'text is required'],
    [{ meetingId: 'm', text: '   ' }, 'text is required'],
    [{ meetingId: 'm', text: 'x'.repeat(20_001) }, 'at most 20000'],
    [{ meetingId: 'm'.repeat(300), text: 'x' }, 'too long'],
  ])('rejects bad input %#', async (args, message) => {
    const { svc, notes } = harness();

    await expect(executeAddMeetingNote(svc, user, args)).resolves.toEqual({
      ok: false,
      error: expect.stringContaining(message),
    });
    expect(notes.appendNote).not.toHaveBeenCalled();
  });

  it('reports a failed write as a result instead of throwing', async () => {
    const { svc, notes, logger } = harness();
    notes.appendNote.mockRejectedValue(new Error('connection reset'));

    await expect(
      executeAddMeetingNote(svc, user, { meetingId: 'meeting_1', text: 'x' }),
    ).resolves.toEqual({ ok: false, error: 'Could not save the note. Please try again.' });
    expect(logger.error).toHaveBeenCalled();
  });
});
