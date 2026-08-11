import type { DrizzleService } from '../../database';
import { MeetingInternalSharesService } from './meeting-internal-shares.service';
import type { MeetingAccessService } from './meeting-access.service';

function selectQuery(rows: unknown[]) {
  const query = { from: jest.fn(), where: jest.fn().mockResolvedValue(rows) };
  query.from.mockReturnValue(query);
  return query;
}

describe('MeetingInternalSharesService', () => {
  it('creates an explicit cross-organization share from an exact recipient email', async () => {
    const values = jest.fn().mockResolvedValue(undefined);
    const drizzle = {
      db: {
        select: jest.fn().mockReturnValue(selectQuery([])),
        insert: jest.fn().mockReturnValue({ values }),
      },
    } as unknown as DrizzleService;
    const accessService = {
      assertViewerCanManageMeetingSharing: jest.fn().mockResolvedValue({
        id: 'meeting-1',
        organizationId: 'owner-org',
        createdBy: 'owner-user',
      }),
      listEligibleOrganizationRecipients: jest.fn().mockResolvedValue([]),
      findExplicitRecipientsByEmail: jest.fn().mockResolvedValue([
        {
          userId: 'external-user',
          name: 'External User',
          email: 'external@partner.example',
          image: null,
        },
      ]),
    } as unknown as MeetingAccessService;
    const service = new MeetingInternalSharesService(drizzle, accessService);
    jest.spyOn(service, 'listShares').mockResolvedValue([]);

    await expect(
      service.createShares(
        'meeting-1',
        {
          id: 'owner-user',
          organizationId: 'owner-org',
          email: 'owner@example.com',
          role: 'member',
          permissions: ['meeting:view'],
        },
        {
          scope: 'direct',
          recipientUserIds: [],
          recipientEmails: ['external@partner.example'],
        },
      ),
    ).resolves.toMatchObject({ created: 1, skipped: 0 });
    expect(values).toHaveBeenCalledWith([
      expect.objectContaining({
        meetingId: 'meeting-1',
        organizationId: 'owner-org',
        recipientUserId: 'external-user',
        sharedByUserId: 'owner-user',
        scope: 'direct',
      }),
    ]);
  });
});
