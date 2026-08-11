import { Controller, Get, Post, Delete, Body, Param } from '@nestjs/common';
import { ShareLinkService } from './services/share-link.service';
import { MeetingAccessService } from './services/meeting-access.service';
import { CreateShareLinkSchema, type CreateShareLinkInput } from './share-link.types';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import { RequirePermissions, Permission } from '../common/guards/permissions.guard';
import { Public } from '../common/decorators/public.decorator';

@Controller()
export class ShareLinkController {
  constructor(
    private readonly shareLinkService: ShareLinkService,
    private readonly accessService: MeetingAccessService,
  ) {}

  @Post('meetings/:id/share-link')
  @RequirePermissions(Permission.MEETING_VIEW)
  async createShareLink(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(CreateShareLinkSchema))
    input: CreateShareLinkInput,
  ) {
    await this.accessService.assertViewerCanManageMeetingSharing(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    return this.shareLinkService.createShareLink(meetingId, user.organizationId, user.id, input);
  }

  @Get('meetings/:id/share-link')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getShareLink(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.accessService.assertViewerCanManageMeetingSharing(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    return this.shareLinkService.getShareLink(meetingId, user.organizationId);
  }

  @Delete('meetings/:id/share-link')
  @RequirePermissions(Permission.MEETING_VIEW)
  async revokeShareLink(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.accessService.assertViewerCanManageMeetingSharing(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    await this.shareLinkService.revokeShareLink(meetingId, user.organizationId);
    return { success: true };
  }

  @Get('share/:token')
  @Public()
  async getPublicSharedContent(@Param('token') token: string) {
    return this.shareLinkService.getPublicSharedContent(token);
  }

  @Get('shared-meetings/:token')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getAuthenticatedSharedContent(
    @CurrentUser() user: RequestUser,
    @Param('token') token: string,
  ) {
    return this.shareLinkService.getAuthenticatedSharedContent(token, user.organizationId);
  }
}
