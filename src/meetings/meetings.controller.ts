import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Inject,
  Headers,
  forwardRef,
} from '@nestjs/common';
import { MeetingsService } from './meetings.service';
import { TranscriptionService } from '../transcription';
import { WebSocketService } from '../websocket/websocket.service';
import {
  CreateMeetingSchema,
  QuickStartMeetingSchema,
  UpdateMeetingSchema,
  AddParticipantSchema,
  CreateMeetingInternalSharesSchema,
  MeetingQuerySchema,
  MeetingSearchQuerySchema,
  RevokeMeetingInternalShareSchema,
  SaveMeetingUserNoteSchema,
  type CreateMeetingInput,
  type QuickStartMeetingInput,
  type UpdateMeetingInput,
  type AddParticipantInput,
  type CreateMeetingInternalSharesInput,
  type MeetingQueryInput,
  type MeetingSearchQueryInput,
  type RevokeMeetingInternalShareInput,
  type SaveMeetingUserNoteInput,
} from './meetings.types';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import { MeetingPrepReportService } from '../briefing';
import { RequirePermissions, Permission } from '../common/guards/permissions.guard';
import { MeetingInternalSharesService } from './services/meeting-internal-shares.service';
import { MeetingAccessService } from './services/meeting-access.service';
import { MeetingSearchService } from './services/meeting-search.service';
import { MeetingActionsService } from './services/meeting-actions.service';
import { MeetingUserNotesService } from './services/meeting-user-notes.service';
import { ActionDispatcherService } from './services/action-dispatcher.service';
import { ActionDetectorService } from '../action-detection/action-detector.service';
import {
  DetectActionSelectionSchema,
  SetActionStatusSchema,
  type DetectActionSelectionInput,
  type SetActionStatusInput,
} from './lib/detected-action.types';

@Controller('meetings')
export class MeetingsController {
  constructor(
    private readonly meetingsService: MeetingsService,
    private readonly transcriptionService: TranscriptionService,
    private readonly internalSharesService: MeetingInternalSharesService,
    private readonly accessService: MeetingAccessService,
    private readonly searchService: MeetingSearchService,
    private readonly actionsService: MeetingActionsService,
    private readonly dispatcher: ActionDispatcherService,
    private readonly actionDetector: ActionDetectorService,
    @Inject(forwardRef(() => WebSocketService))
    private readonly websocket: WebSocketService,
    private readonly prepReports: MeetingPrepReportService,
    private readonly userNotes: MeetingUserNotesService,
  ) {}

  @Post()
  @RequirePermissions(Permission.MEETING_CREATE)
  async create(
    @CurrentUser() user: RequestUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(CreateMeetingSchema)) input: CreateMeetingInput,
  ) {
    return this.meetingsService.create(user, input, idempotencyKey);
  }

  @Post('quick-start')
  @RequirePermissions(Permission.MEETING_CREATE)
  async quickStart(
    @CurrentUser() user: RequestUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(QuickStartMeetingSchema))
    input: QuickStartMeetingInput,
  ) {
    return this.meetingsService.quickStart(user, input, idempotencyKey);
  }

  @Get()
  @RequirePermissions(Permission.MEETING_VIEW)
  async findAll(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(MeetingQuerySchema)) query: MeetingQueryInput,
  ) {
    const viewer = {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    };

    return query.view === 'dashboard'
      ? this.meetingsService.findAllForDashboard(viewer, query)
      : this.meetingsService.findAll(viewer, query);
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

  @Get(':id/dashboard')
  @RequirePermissions(Permission.MEETING_VIEW)
  async findDashboardById(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    return this.meetingsService.findDashboardById(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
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

  @Get(':id/actions')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getActions(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    return this.actionsService.list(meetingId, user.organizationId);
  }

  @Post(':id/actions/:actionId/dispatch')
  @RequirePermissions(Permission.MEETING_VIEW)
  async dispatchAction(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Param('actionId') actionId: string,
  ) {
    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    return this.dispatcher.dispatch(meetingId, actionId, user);
  }

  @Patch(':id/actions/:actionId')
  @RequirePermissions(Permission.MEETING_VIEW)
  async setActionStatus(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Param('actionId') actionId: string,
    @Body(new ZodValidationPipe(SetActionStatusSchema)) input: SetActionStatusInput,
  ) {
    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    return this.actionsService.setStatus(meetingId, actionId, user.organizationId, input.status);
  }

  @Post(':id/actions/detect')
  @RequirePermissions(Permission.MEETING_VIEW)
  async detectAction(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(DetectActionSelectionSchema)) input: DetectActionSelectionInput,
  ) {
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
    return this.actionDetector.detectFromSelection({
      meetingId,
      transcriptionId: transcript.id,
      organizationId: user.organizationId,
      text: input.text,
      segmentId: input.segmentId ?? null,
      startTime: input.startTime ?? null,
      userId: user.id,
    });
  }

  @Get(':id/prep-report')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getPrepReport(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    const report = await this.prepReports.findByMeeting({
      organizationId: user.organizationId,
      userId: user.id,
      meetingId,
    });
    return { report };
  }

  // The caller's own private notes on a meeting they can open.
  @Get(':id/notes')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getNotes(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.assertCanKeepNotes(user, meetingId);
    return this.userNotes.getNote(user.organizationId, user.id, meetingId);
  }

  @Put(':id/notes')
  @RequirePermissions(Permission.MEETING_VIEW)
  async saveNotes(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(SaveMeetingUserNoteSchema)) input: SaveMeetingUserNoteInput,
  ) {
    await this.assertCanKeepNotes(user, meetingId);
    const result = await this.userNotes.saveNote(
      user.organizationId,
      user.id,
      meetingId,
      input.content,
      input.baseUpdatedAt ? new Date(input.baseUpdatedAt) : undefined,
    );
    // The stored note changed since the client read it: send it back to merge.
    if (!result.saved) throw new ConflictException(result.current);
    return result.note;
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
    await this.assertMeetingWriteAccess(user, meetingId, 'delete');
    return this.meetingsService.delete(meetingId, user.organizationId);
  }

  @Post(':id/start')
  @RequirePermissions(Permission.MEETING_SHARE)
  async startMeeting(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'start');
    return this.meetingsService.startMeeting(user, meetingId, idempotencyKey);
  }

  @Post(':id/end')
  @RequirePermissions(Permission.MEETING_CREATE)
  async endMeeting(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
    await this.assertMeetingWriteAccess(user, meetingId, 'end');
    await this.meetingsService.preflightEndMeeting(meetingId, user.organizationId);
    await this.websocket.closeLiveSessionsEverywhere(meetingId);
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

  /**
   * Notes rows reference the meeting within the caller's organization, so a
   * meeting shared in from another organization 404s like any it can't open.
   */
  private async assertCanKeepNotes(user: RequestUser, meetingId: string): Promise<void> {
    const viewer = {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    };
    await this.accessService.assertMeetingBelongsToViewerOrganization(meetingId, viewer);
    await this.accessService.assertViewerCanAccessMeeting(meetingId, viewer);
  }

  private async assertMeetingWriteAccess(
    user: RequestUser,
    meetingId: string,
    action: string,
  ): Promise<void> {
    await this.accessService.assertMeetingBelongsToViewerOrganization(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    if (this.accessService.isAdminOrOwner(user.role)) return;
    const access = await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });
    if (
      action === 'delete' ? !access.canDelete : !access.canShare && !access.canRegenerateSummary
    ) {
      throw new ForbiddenException(`Cannot ${action} this meeting`);
    }
  }
}
