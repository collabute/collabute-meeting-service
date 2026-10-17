import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY, Permission } from '../common/guards/permissions.guard';
import type { RequestUser } from '../common';
import type { MeetingsController as MeetingsControllerType } from './meetings.controller';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

jest.mock('./meetings.service', () => ({
  MeetingsService: class {},
}));

jest.mock('../database', () => ({
  meetingSourceEnum: { enumValues: ['MANUAL'] },
  meetingStatusEnum: {
    enumValues: ['SCHEDULED', 'IN_PROGRESS', 'PROCESSING', 'COMPLETED'],
  },
}));

jest.mock('../transcription', () => ({
  TranscriptionService: class {},
}));

jest.mock('./services/meeting-internal-shares.service', () => ({
  MeetingInternalSharesService: class {},
}));

jest.mock('./services/meeting-access.service', () => ({
  MeetingAccessService: class {},
}));

jest.mock('./services/meeting-search.service', () => ({
  MeetingSearchService: class {},
}));

// oxlint-disable-next-line typescript/no-require-imports -- load after Jest module mocks
const { MeetingsController } = require('./meetings.controller') as {
  MeetingsController: typeof MeetingsControllerType;
};

describe('MeetingsController', () => {
  const memberUser: RequestUser = {
    id: 'user-1',
    organizationId: 'org-1',
    email: 'member@example.com',
    role: 'member',
    permissions: [Permission.MEETING_CREATE],
  };

  let meetingsService: {
    findAll: jest.Mock;
    findAllForDashboard: jest.Mock;
    findDashboardById: jest.Mock;
    preflightEndMeeting: jest.Mock;
    endMeeting: jest.Mock;
    delete: jest.Mock;
  };
  let accessService: {
    isAdminOrOwner: jest.Mock;
    assertMeetingBelongsToViewerOrganization: jest.Mock;
    assertViewerCanAccessMeeting: jest.Mock;
  };
  let controller: MeetingsControllerType;
  let liveSessions: { closeLiveSessionsEverywhere: jest.Mock };

  beforeEach(() => {
    meetingsService = {
      findAll: jest.fn().mockResolvedValue({ meetings: [] }),
      findAllForDashboard: jest.fn().mockResolvedValue({ meetings: [] }),
      findDashboardById: jest.fn().mockResolvedValue({ id: 'meeting-1' }),
      preflightEndMeeting: jest.fn().mockResolvedValue(undefined),
      endMeeting: jest.fn().mockResolvedValue({ id: 'meeting-1' }),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    accessService = {
      isAdminOrOwner: jest.fn().mockReturnValue(false),
      assertMeetingBelongsToViewerOrganization: jest.fn().mockResolvedValue({
        id: 'meeting-1',
        organizationId: 'org-1',
        createdBy: 'user-1',
      }),
      assertViewerCanAccessMeeting: jest.fn().mockResolvedValue({
        kind: 'participant',
        sharedBy: null,
        canShare: true,
        canRegenerateSummary: true,
        canDelete: false,
      }),
    };
    liveSessions = { closeLiveSessionsEverywhere: jest.fn().mockResolvedValue(undefined) };

    controller = new MeetingsController(
      meetingsService as never,
      {} as never,
      {} as never,
      accessService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      liveSessions as never,
      { findByMeeting: jest.fn() } as never,
    );
  });

  it('uses compact dashboard queries only when the dashboard view is requested', async () => {
    await controller.findAll(memberUser, {
      page: 1,
      limit: 50,
      view: 'dashboard',
    });

    expect(meetingsService.findAllForDashboard).toHaveBeenCalledWith(
      {
        userId: 'user-1',
        organizationId: 'org-1',
        email: 'member@example.com',
        role: 'member',
      },
      { page: 1, limit: 50, view: 'dashboard' },
    );
    expect(meetingsService.findAll).not.toHaveBeenCalled();

    await controller.findAll(memberUser, { page: 1, limit: 20 });
    expect(meetingsService.findAll).toHaveBeenCalledTimes(1);
  });

  it('uses the compact detail query for the dashboard detail endpoint', async () => {
    await expect(controller.findDashboardById(memberUser, 'meeting-1')).resolves.toEqual({
      id: 'meeting-1',
    });
    expect(meetingsService.findDashboardById).toHaveBeenCalledWith('meeting-1', {
      userId: 'user-1',
      organizationId: 'org-1',
      email: 'member@example.com',
      role: 'member',
    });
  });

  it('guards meeting finalization with meeting:create for member-created meetings', () => {
    const reflector = new Reflector();
    const permissions = reflector.get<string[]>(PERMISSIONS_KEY, controller.endMeeting);

    expect(permissions).toEqual([Permission.MEETING_CREATE]);
    expect(permissions).not.toContain(Permission.MEETING_SHARE);
  });

  it('allows a member with create permission to end a writable meeting', async () => {
    await expect(controller.endMeeting(memberUser, 'meeting-1')).resolves.toEqual({
      id: 'meeting-1',
    });

    expect(accessService.assertViewerCanAccessMeeting).toHaveBeenCalledWith('meeting-1', {
      userId: 'user-1',
      organizationId: 'org-1',
      email: 'member@example.com',
      role: 'member',
    });
    expect(meetingsService.preflightEndMeeting).toHaveBeenCalledWith('meeting-1', 'org-1');
    expect(meetingsService.endMeeting).toHaveBeenCalledWith('meeting-1', 'org-1');
    expect(liveSessions.closeLiveSessionsEverywhere).toHaveBeenCalledWith('meeting-1');
  });

  it('still blocks members without meeting write access', async () => {
    accessService.assertViewerCanAccessMeeting.mockResolvedValue({
      kind: 'shared_direct',
      sharedBy: null,
      canShare: false,
      canRegenerateSummary: false,
      canDelete: false,
    });

    await expect(controller.endMeeting(memberUser, 'meeting-1')).rejects.toThrow(
      ForbiddenException,
    );
    expect(meetingsService.endMeeting).not.toHaveBeenCalled();
    expect(liveSessions.closeLiveSessionsEverywhere).not.toHaveBeenCalled();
    await expect(controller.delete(memberUser, 'meeting-1')).rejects.toThrow(ForbiddenException);
    expect(meetingsService.delete).not.toHaveBeenCalled();
  });

  it('allows an admin with meeting:delete permission to delete a meeting', async () => {
    const adminUser: RequestUser = {
      ...memberUser,
      role: 'admin',
      permissions: [Permission.MEETING_DELETE],
    };
    accessService.isAdminOrOwner.mockReturnValue(true);

    await expect(controller.delete(adminUser, 'meeting-1')).resolves.toBeUndefined();
    expect(meetingsService.delete).toHaveBeenCalledWith('meeting-1', 'org-1');
  });

  it('does not perform side effects when a foreign-organization admin targets a meeting', async () => {
    const adminUser: RequestUser = {
      ...memberUser,
      role: 'admin',
      permissions: [Permission.MEETING_CREATE],
    };
    accessService.isAdminOrOwner.mockReturnValue(true);
    accessService.assertMeetingBelongsToViewerOrganization.mockRejectedValue(
      new Error('Meeting not found'),
    );

    await expect(controller.endMeeting(adminUser, 'foreign-meeting')).rejects.toThrow(
      'Meeting not found',
    );
    expect(liveSessions.closeLiveSessionsEverywhere).not.toHaveBeenCalled();
    expect(meetingsService.endMeeting).not.toHaveBeenCalled();
  });

  it('waits for the provider tail flush before starting final processing', async () => {
    let finishClose: (() => void) | undefined;
    liveSessions.closeLiveSessionsEverywhere.mockReturnValue(
      new Promise<void>((resolve) => {
        finishClose = resolve;
      }),
    );

    const ending = controller.endMeeting(memberUser, 'meeting-1');
    await Promise.resolve();
    expect(meetingsService.endMeeting).not.toHaveBeenCalled();

    finishClose?.();
    await ending;
    expect(meetingsService.endMeeting).toHaveBeenCalledWith('meeting-1', 'org-1');
  });

  it('does not close transcription when lifecycle preflight rejects the end', async () => {
    meetingsService.preflightEndMeeting.mockRejectedValue(
      new Error('Ownership-backed meetings must end through the fenced audio-end lifecycle'),
    );

    await expect(controller.endMeeting(memberUser, 'meeting-1')).rejects.toThrow(
      'Ownership-backed meetings must end through the fenced audio-end lifecycle',
    );
    expect(liveSessions.closeLiveSessionsEverywhere).not.toHaveBeenCalled();
    expect(meetingsService.endMeeting).not.toHaveBeenCalled();
  });
});
