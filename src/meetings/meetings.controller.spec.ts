import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY, Permission } from '../common/guards/permissions.guard';
import type { RequestUser } from '../common';
import type { MeetingsController as MeetingsControllerType } from './meetings.controller';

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

  let meetingsService: { endMeeting: jest.Mock };
  let accessService: {
    isAdminOrOwner: jest.Mock;
    assertViewerCanAccessMeeting: jest.Mock;
  };
  let controller: MeetingsControllerType;

  beforeEach(() => {
    meetingsService = {
      endMeeting: jest.fn().mockResolvedValue({ id: 'meeting-1' }),
    };
    accessService = {
      isAdminOrOwner: jest.fn().mockReturnValue(false),
      assertViewerCanAccessMeeting: jest.fn().mockResolvedValue({
        kind: 'participant',
        sharedBy: null,
        canShare: true,
        canRegenerateSummary: true,
      }),
    };

    controller = new MeetingsController(
      meetingsService as never,
      {} as never,
      {} as never,
      accessService as never,
      {} as never,
    );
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
    expect(meetingsService.endMeeting).toHaveBeenCalledWith('meeting-1', 'org-1');
  });

  it('still blocks members without meeting write access', async () => {
    accessService.assertViewerCanAccessMeeting.mockResolvedValue({
      kind: 'shared_direct',
      sharedBy: null,
      canShare: false,
      canRegenerateSummary: false,
    });

    await expect(controller.endMeeting(memberUser, 'meeting-1')).rejects.toThrow(
      ForbiddenException,
    );
    expect(meetingsService.endMeeting).not.toHaveBeenCalled();
  });
});
