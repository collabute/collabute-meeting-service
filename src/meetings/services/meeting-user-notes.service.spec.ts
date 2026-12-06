import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { EMPTY_NOTE_UPDATED_AT, MeetingUserNotesService } from './meeting-user-notes.service';

type UpsertConfig = { target: unknown[]; set: { content: unknown; updatedAt: SQL } };

function harness(options: { selectRows?: unknown[]; returningRows?: unknown[]; access?: unknown }) {
  const calls: { values?: Record<string, unknown>; upsert?: UpsertConfig } = {};
  const limit = jest.fn().mockResolvedValue(options.selectRows ?? []);
  const where = jest.fn(() => ({ limit }));
  const drizzle = {
    db: {
      select: jest.fn(() => ({ from: jest.fn(() => ({ where })) })),
      insert: jest.fn(() => ({
        values: jest.fn((values: Record<string, unknown>) => {
          calls.values = values;
          return {
            onConflictDoUpdate: jest.fn((config: UpsertConfig) => {
              calls.upsert = config;
              return { returning: jest.fn().mockResolvedValue(options.returningRows ?? []) };
            }),
          };
        }),
      })),
    },
  };
  const accessService = {
    getViewerAccessForMeeting: jest.fn().mockResolvedValue(options.access ?? null),
  };
  const service = new MeetingUserNotesService(drizzle as never, accessService as never);
  return { service, calls, drizzle, accessService, where };
}

const render = (value: unknown) => new PgDialect().sqlToQuery(value as SQL).sql;

describe('MeetingUserNotesService', () => {
  const savedAt = new Date('2026-12-06T10:00:00.000Z');

  it('returns an empty note dated just after the epoch when the user has none', async () => {
    const { service } = harness({ selectRows: [] });

    await expect(service.getNote('org_1', 'user_1', 'meeting_1')).resolves.toEqual({
      content: '',
      updatedAt: '1970-01-01T00:00:00.001Z',
    });
    // The desktop drops timestamps <= 0, so the default must parse above 0.
    expect(Date.parse(EMPTY_NOTE_UPDATED_AT)).toBeGreaterThan(0);
  });

  it("returns the user's stored note", async () => {
    const { service } = harness({ selectRows: [{ content: 'agenda', updatedAt: savedAt }] });

    await expect(service.getNote('org_1', 'user_1', 'meeting_1')).resolves.toEqual({
      content: 'agenda',
      updatedAt: '2026-12-06T10:00:00.000Z',
    });
  });

  it('saves by upserting on (meeting, user) with the server clock', async () => {
    const { service, calls } = harness({ returningRows: [{ content: 'new', updatedAt: savedAt }] });

    await expect(service.saveNote('org_1', 'user_1', 'meeting_1', 'new')).resolves.toEqual({
      content: 'new',
      updatedAt: '2026-12-06T10:00:00.000Z',
    });
    expect(calls.values).toEqual({
      organizationId: 'org_1',
      meetingId: 'meeting_1',
      userId: 'user_1',
      content: 'new',
    });
    expect(calls.upsert?.target.map((column) => (column as { name: string }).name)).toEqual([
      'meeting_id',
      'user_id',
    ]);
    expect(calls.upsert?.set.content).toBe('new');
    expect(render(calls.upsert?.set.updatedAt)).toBe('now()');
  });

  it('appends to an empty note as the whole content', async () => {
    const { service, calls } = harness({
      returningRows: [{ content: 'first', updatedAt: savedAt }],
    });

    await expect(service.appendNote('org_1', 'user_1', 'meeting_1', 'first')).resolves.toEqual({
      content: 'first',
      updatedAt: '2026-12-06T10:00:00.000Z',
    });
    // A new row starts as the appended text.
    expect(calls.values?.content).toBe('first');
  });

  it('appends after existing content with a blank line, atomically in SQL', async () => {
    const { service, calls } = harness({
      returningRows: [{ content: 'old\n\nmore', updatedAt: savedAt }],
    });

    await expect(service.appendNote('org_1', 'user_1', 'meeting_1', 'more')).resolves.toEqual({
      content: 'old\n\nmore',
      updatedAt: '2026-12-06T10:00:00.000Z',
    });
    expect(calls.upsert?.target.map((column) => (column as { name: string }).name)).toEqual([
      'meeting_id',
      'user_id',
    ]);
    expect(render(calls.upsert?.set.content)).toBe(
      `CASE WHEN "meeting_user_notes"."content" = '' THEN excluded."content" ELSE "meeting_user_notes"."content" || E'\\n\\n' || excluded."content" END`,
    );
    expect(render(calls.upsert?.set.updatedAt)).toBe('now()');
  });

  it('finds a meeting only when the viewer can open it', async () => {
    const viewer = { userId: 'user_1', organizationId: 'org_1' };
    const denied = harness({ access: null, selectRows: [{ id: 'meeting_1', title: 'Sync' }] });
    await expect(denied.service.findAccessibleMeeting(viewer, 'meeting_1')).resolves.toBeNull();
    expect(denied.drizzle.db.select).not.toHaveBeenCalled();

    const allowed = harness({
      access: { kind: 'participant' },
      selectRows: [{ id: 'meeting_1', title: 'Sync' }],
    });
    await expect(allowed.service.findAccessibleMeeting(viewer, 'meeting_1')).resolves.toEqual({
      id: 'meeting_1',
      title: 'Sync',
    });
    expect(allowed.accessService.getViewerAccessForMeeting).toHaveBeenCalledWith(
      'meeting_1',
      viewer,
    );
  });
});
