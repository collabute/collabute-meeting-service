import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DrizzleService } from '../../database';
import { MeetingAccessService } from './meeting-access.service';

function participantQuery(rows: Array<{ id: string }>) {
  const query = {
    from: jest.fn(),
    where: jest.fn().mockResolvedValue(rows),
  };
  query.from.mockReturnValue(query);
  return query;
}

function sharesQuery(rows: unknown[]) {
  const query = {
    from: jest.fn(),
    innerJoin: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn().mockResolvedValue(rows),
  };
  query.from.mockReturnValue(query);
  query.innerJoin.mockReturnValue(query);
  query.where.mockReturnValue(query);
  return query;
}

function policyQuery(
  rows: Array<{ mode: 'off' | 'organization' | 'selected'; userIds: string[] }>,
) {
  const query = {
    from: jest.fn(),
    where: jest.fn(),
    limit: jest.fn().mockResolvedValue(rows),
  };
  query.from.mockReturnValue(query);
  query.where.mockReturnValue(query);
  return query;
}

function organizationMeetingsQuery(rows: Array<{ id: string }>) {
  const query = {
    from: jest.fn(),
    where: jest.fn().mockResolvedValue(rows),
  };
  query.from.mockReturnValue(query);
  return query;
}

describe('MeetingAccessService sharing isolation', () => {
  it.each([
    {
      policy: { mode: 'organization' as const, userIds: [] },
      expectedKind: 'shared_org' as const,
    },
    {
      policy: { mode: 'selected' as const, userIds: ['viewer-1'] },
      expectedKind: 'shared_direct' as const,
    },
  ])('grants $expectedKind access to covered viewers', async ({ policy, expectedKind }) => {
    const select = jest
      .fn()
      .mockReturnValueOnce(participantQuery([]))
      .mockReturnValueOnce(sharesQuery([]))
      .mockReturnValueOnce(policyQuery([policy]))
      .mockReturnValueOnce(organizationMeetingsQuery([{ id: 'meeting-1' }]));
    const service = new MeetingAccessService({
      db: { select },
    } as unknown as DrizzleService);

    const access = await service.getViewerAccessForMeeting('meeting-1', {
      userId: 'viewer-1',
      organizationId: 'org-1',
      email: 'viewer@example.com',
      role: 'member',
    });

    expect(access).toEqual({
      kind: expectedKind,
      sharedBy: null,
      canShare: false,
      canRegenerateSummary: false,
      canDelete: false,
    });
  });

  it('does not grant selected access to an unlisted viewer', async () => {
    const select = jest
      .fn()
      .mockReturnValueOnce(participantQuery([]))
      .mockReturnValueOnce(sharesQuery([]))
      .mockReturnValueOnce(policyQuery([{ mode: 'selected', userIds: ['someone-else'] }]));
    const service = new MeetingAccessService({
      db: { select },
    } as unknown as DrizzleService);

    await expect(
      service.assertViewerCanAccessMeeting('meeting-1', {
        userId: 'viewer-1',
        organizationId: 'org-1',
      }),
    ).rejects.toThrow('Meeting not found');
  });

  it('does not grant organization policy access to a meeting owned by another organization', async () => {
    const select = jest
      .fn()
      .mockReturnValueOnce(participantQuery([]))
      .mockReturnValueOnce(sharesQuery([]))
      .mockReturnValueOnce(policyQuery([{ mode: 'organization', userIds: [] }]))
      .mockReturnValueOnce(organizationMeetingsQuery([]));
    const service = new MeetingAccessService({
      db: { select },
    } as unknown as DrizzleService);

    await expect(
      service.assertViewerCanAccessMeeting('other-org-meeting', {
        userId: 'viewer-1',
        organizationId: 'org-1',
      }),
    ).rejects.toThrow('Meeting not found');
  });

  it('grants a directly shared meeting across organization boundaries', async () => {
    const select = jest
      .fn()
      .mockReturnValueOnce(participantQuery([]))
      .mockReturnValueOnce(
        sharesQuery([
          {
            meetingId: 'other-org-meeting',
            scope: 'direct',
            sharedByUserId: 'owner-user',
            sharedByName: 'Meeting Owner',
            sharedByEmail: 'owner@example.com',
            sharedByImage: null,
            createdAt: new Date('2026-08-01T08:00:00.000Z'),
          },
        ]),
      )
      .mockReturnValueOnce(policyQuery([{ mode: 'off', userIds: [] }]));
    const service = new MeetingAccessService({ db: { select } } as unknown as DrizzleService);

    await expect(
      service.getViewerAccessForMeeting('other-org-meeting', {
        userId: 'external-viewer',
        organizationId: 'org-external',
      }),
    ).resolves.toMatchObject({
      kind: 'shared_direct',
      sharedBy: { userId: 'owner-user' },
      canShare: false,
    });
  });

  it('does not grant participant-derived access across organization boundaries', async () => {
    const select = jest
      .fn()
      .mockReturnValueOnce(participantQuery([]))
      .mockReturnValueOnce(sharesQuery([]))
      .mockReturnValueOnce(policyQuery([{ mode: 'off', userIds: [] }]));
    const service = new MeetingAccessService({ db: { select } } as unknown as DrizzleService);

    await expect(
      service.getViewerAccessForMeeting('other-org-meeting', {
        userId: 'external-participant',
        organizationId: 'org-external',
        email: 'participant@external.example',
      }),
    ).resolves.toBeNull();
  });

  it('tenant-scopes participant and explicit-share predicates', () => {
    const service = new MeetingAccessService({} as DrizzleService);
    const predicate = service.buildAccessibleMeetingWhere({
      userId: 'viewer-1',
      organizationId: 'org-1',
      email: 'viewer@example.com',
    });
    const query = new PgDialect().sqlToQuery(predicate as SQL).sql;

    expect(query).toContain('"meetings"."organization_id" = $');
    expect(query).toContain('mis.organization_id = "meetings"."organization_id"');
  });
});
