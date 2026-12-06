import { drizzle } from 'drizzle-orm/node-postgres';
import {
  APPENDED_NOTE_UPDATED_AT,
  EMPTY_NOTE_UPDATED_AT,
  MeetingUserNotesService,
} from './meeting-user-notes.service';

type Rendered = { sql: string; params: unknown[] };

/**
 * Inserts go through drizzle's real query builder (a mock client, no
 * database), so the tests assert the SQL that would actually run.
 */
function harness(options: { selectRows?: unknown[]; returningRows?: unknown[]; access?: unknown }) {
  const builder = drizzle.mock();
  const inserts: Rendered[] = [];
  const limit = jest.fn().mockResolvedValue(options.selectRows ?? []);
  const db = {
    select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => ({ limit })) })) })),
    insert: jest.fn((table: Parameters<typeof builder.insert>[0]) => {
      const insert = builder.insert(table);
      const values = insert.values.bind(insert);
      return {
        values: (rows: Parameters<typeof values>[0]) => {
          const query = values(rows);
          const returning = query.returning.bind(query);
          (query as unknown as { returning: unknown }).returning = (
            fields: Parameters<typeof returning>[0],
          ) => {
            inserts.push(returning(fields).toSQL());
            return Promise.resolve(options.returningRows ?? []);
          };
          return query;
        },
      };
    }),
  };
  const accessService = {
    getViewerAccessForMeeting: jest.fn().mockResolvedValue(options.access ?? null),
  };
  const service = new MeetingUserNotesService({ db } as never, accessService as never);
  return { service, inserts, db, accessService };
}

const APPEND_CASE = `CASE WHEN "meeting_user_notes"."content" = '' THEN excluded."content" ELSE "meeting_user_notes"."content" || E'\\n\\n' || excluded."content" END`;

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

  describe('saveNote', () => {
    it('upserts on (meeting, user) with the server clock and no guard by default', async () => {
      const { service, inserts } = harness({
        returningRows: [{ content: 'new', updatedAt: savedAt }],
      });

      await expect(service.saveNote('org_1', 'user_1', 'meeting_1', 'new')).resolves.toEqual({
        saved: true,
        note: { content: 'new', updatedAt: '2026-12-06T10:00:00.000Z' },
      });
      const [query] = inserts;
      expect(query.sql).toContain(
        'on conflict ("meeting_id","user_id") do update set "content" = $',
      );
      expect(query.sql).toContain('"updated_at" = now()');
      expect(query.sql).not.toContain(' where ');
      expect(query.params).toEqual(expect.arrayContaining(['org_1', 'meeting_1', 'user_1', 'new']));
    });

    it('only overwrites a stored note no newer than baseUpdatedAt (ms precision)', async () => {
      const { service, inserts } = harness({
        returningRows: [{ content: 'new', updatedAt: savedAt }],
      });

      await expect(
        service.saveNote('org_1', 'user_1', 'meeting_1', 'new', new Date('2026-12-06T09:00:00Z')),
      ).resolves.toMatchObject({ saved: true });
      const [query] = inserts;
      expect(query.sql).toMatch(
        /do update set .* where date_trunc\('milliseconds', "meeting_user_notes"\."updated_at"\) <= \$\d+::timestamptz returning/,
      );
      expect(query.params).toContain('2026-12-06T09:00:00.000Z');
    });

    it('writes nothing and returns the current note when the stored one is newer', async () => {
      const { service } = harness({
        returningRows: [],
        selectRows: [{ content: 'theirs', updatedAt: savedAt }],
      });

      await expect(
        service.saveNote('org_1', 'user_1', 'meeting_1', 'mine', new Date('2026-12-06T09:00:00Z')),
      ).resolves.toEqual({
        saved: false,
        current: { content: 'theirs', updatedAt: '2026-12-06T10:00:00.000Z' },
      });
    });
  });

  describe('appendNote', () => {
    it('creates a missing note dated 2 ms after the epoch so local desktop notes still win', async () => {
      const { service, inserts } = harness({
        returningRows: [{ content: 'first', updatedAt: new Date(2) }],
      });

      await expect(service.appendNote('org_1', 'user_1', 'meeting_1', 'first')).resolves.toEqual({
        content: 'first',
        updatedAt: '1970-01-01T00:00:00.002Z',
      });
      expect(APPENDED_NOTE_UPDATED_AT).toBe('1970-01-01T00:00:00.002Z');
      const [query] = inserts;
      // The inserted row's updated_at is a bound value, not default/now().
      expect(query.sql).toMatch(
        /values \(\$\d+, \$\d+, \$\d+, \$\d+, \$\d+, default, \$\d+\) on conflict/,
      );
      expect(query.params).toEqual(expect.arrayContaining(['first', '1970-01-01T00:00:00.002Z']));
    });

    it('appends to an existing note after a blank line with now(), atomically in SQL', async () => {
      const { service, inserts } = harness({
        returningRows: [{ content: 'old\n\nmore', updatedAt: savedAt }],
      });

      await expect(service.appendNote('org_1', 'user_1', 'meeting_1', 'more')).resolves.toEqual({
        content: 'old\n\nmore',
        updatedAt: '2026-12-06T10:00:00.000Z',
      });
      const [query] = inserts;
      expect(query.sql).toContain(
        `on conflict ("meeting_id","user_id") do update set "content" = ${APPEND_CASE}, "updated_at" = now()`,
      );
    });

    it('refuses in the same statement when the result would pass 90,000 bytes', async () => {
      const { service, inserts } = harness({ returningRows: [] });

      await expect(service.appendNote('org_1', 'user_1', 'meeting_1', 'more')).resolves.toBeNull();
      const [query] = inserts;
      const guard = query.sql.match(/ where octet_length\((.*)\) <= \$(\d+) returning/);
      expect(guard?.[1]).toBe(APPEND_CASE);
      expect(query.params[Number(guard?.[2]) - 1]).toBe(90_000);
    });

    it('refuses text that alone passes 90,000 bytes without querying', async () => {
      const { service, db } = harness({});

      // 30,001 three-byte characters: under the tool's character cap, over the byte cap.
      await expect(
        service.appendNote('org_1', 'user_1', 'meeting_1', '€'.repeat(30_001)),
      ).resolves.toBeNull();
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  it('finds a meeting only when the viewer can open it', async () => {
    const viewer = { userId: 'user_1', organizationId: 'org_1' };
    const denied = harness({ access: null, selectRows: [{ id: 'meeting_1', title: 'Sync' }] });
    await expect(denied.service.findAccessibleMeeting(viewer, 'meeting_1')).resolves.toBeNull();
    expect(denied.db.select).not.toHaveBeenCalled();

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
