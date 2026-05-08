import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { MeetingsService } from './meetings.service';
import { TranscriptionService } from '../transcription';
import {
  CreateMeetingSchema,
  QuickStartMeetingSchema,
  UpdateMeetingSchema,
  AddParticipantSchema,
  CreateMeetingInternalSharesSchema,
  MeetingQuerySchema,
  MeetingSearchQuerySchema,
  RevokeMeetingInternalShareSchema,
  type CreateMeetingInput,
  type QuickStartMeetingInput,
  type UpdateMeetingInput,
  type AddParticipantInput,
  type CreateMeetingInternalSharesInput,
  type MeetingQueryInput,
  type MeetingSearchQueryInput,
  type RevokeMeetingInternalShareInput,
} from './meetings.types';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import { RequirePermissions, Permission } from '../common/guards/permissions.guard';
import { MeetingInternalSharesService } from './services/meeting-internal-shares.service';
import { MeetingAccessService } from './services/meeting-access.service';
import { MeetingSearchService } from './services/meeting-search.service';

@Controller('meetings')
export class MeetingsController {
  constructor(
    private readonly meetingsService: MeetingsService,
    private readonly transcriptionService: TranscriptionService,
    private readonly internalSharesService: MeetingInternalSharesService,
    private readonly accessService: MeetingAccessService,
    private readonly searchService: MeetingSearchService,
  ) {}

  @Post()
  @RequirePermissions(Permission.MEETING_CREATE)
  async create(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(CreateMeetingSchema)) input: CreateMeetingInput,
  ) {
    return this.meetingsService.create(user.organizationId, user.id, input);
  }

  @Post('quick-start')
  @RequirePermissions(Permission.MEETING_CREATE)
  async quickStart(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(QuickStartMeetingSchema))
    input: QuickStartMeetingInput,
  ) {
    return this.meetingsService.quickStart(user.organizationId, user.id, input);
  }

  @Get()
  @RequirePermissions(Permission.MEETING_VIEW)
  async findAll(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(MeetingQuerySchema)) query: MeetingQueryInput,
  ) {
    return this.meetingsService.findAll(
      {
        userId: user.id,
        organizationId: user.organizationId,
        email: user.email,
        role: user.role,
      },
      query,
    );
  }

  @Get('search')
  @RequirePermissions(Permission.MEETING_VIEW)
  async search(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(MeetingSearchQuerySchema)) query: MeetingSearchQueryInput,
  ) {
    return this.searchService.search(
      {
        userId: user.id,
        organizationId: user.organizationId,
        email: user.email,
        role: user.role,
      },
      query.q,
      query.limit,
    );
  }

  @Get(':id/transcript')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getTranscript(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });

    const transcript = await this.transcriptionService.getTranscription(
      meetingId,
      user.organizationId,
    );

    if (!transcript) {
      throw new NotFoundException('Transcript not found');
    }

    return transcript;
  }

  @Get(':id')
  @RequirePermissions(Permission.MEETING_VIEW)
  async findById(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    return this.meetingsService.findById(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
  }

  @Get(':id/internal-shares')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getInternalShares(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    return this.internalSharesService.listShares(meetingId, user);
  }

  @Post(':id/internal-shares')
  @RequirePermissions(Permission.MEETING_VIEW)
  async createInternalShares(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(CreateMeetingInternalSharesSchema))
    input: CreateMeetingInternalSharesInput,
  ) {
    return this.internalSharesService.createShares(meetingId, user, input);
  }

  @Post(':id/internal-shares/revoke')
  @RequirePermissions(Permission.MEETING_VIEW)
  async revokeInternalShare(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(RevokeMeetingInternalShareSchema))
    input: RevokeMeetingInternalShareInput,
  ) {
    return this.internalSharesService.revokeShare(meetingId, user, input);
  }

  @Patch(':id')
  @RequirePermissions(Permission.MEETING_SHARE)
  async update(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(UpdateMeetingSchema)) input: UpdateMeetingInput,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'update');
    return this.meetingsService.update(meetingId, user.organizationId, input);
  }

  @Delete(':id')
  @RequirePermissions(Permission.MEETING_DELETE)
  async delete(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    return this.meetingsService.delete(meetingId, user.organizationId);
  }

  @Post(':id/start')
  @RequirePermissions(Permission.MEETING_SHARE)
  async startMeeting(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.assertMeetingWriteAccess(user, meetingId, 'start');
    return this.meetingsService.startMeeting(meetingId, user.organizationId);
  }

  @Post(':id/end')
  @RequirePermissions(Permission.MEETING_CREATE)
  async endMeeting(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.assertMeetingWriteAccess(user, meetingId, 'end');
    return this.meetingsService.endMeeting(meetingId, user.organizationId);
  }

  @Post(':id/participants')
  @RequirePermissions(Permission.MEETING_SHARE)
  async addParticipant(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(AddParticipantSchema))
    input: AddParticipantInput,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'add participants');
    return this.meetingsService.addParticipant(meetingId, user.organizationId, input);
  }

  @Post(':id/regenerate-summary')
  @RequirePermissions(Permission.MEETING_SHARE)
  async regenerateSummary(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.assertMeetingWriteAccess(user, meetingId, 'regenerate summary');
    return this.meetingsService.regenerateSummary(meetingId, user.organizationId);
  }

  private async assertMeetingWriteAccess(
    user: RequestUser,
    meetingId: string,
    action: string,
  ): Promise<void> {
    if (this.accessService.isAdminOrOwner(user.role)) return;
    const access = await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    if (!access.canShare && !access.canRegenerateSummary) {
      throw new ForbiddenException(`Cannot ${action} this meeting`);
    }
  }
}
