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
} from '@nestjs/common';
import { MeetingsService } from './meetings.service';
import { TranscriptionService } from '../transcription';
import {
  CreateMeetingSchema,
  QuickStartMeetingSchema,
  UpdateMeetingSchema,
  AddParticipantSchema,
  MeetingQuerySchema,
  type CreateMeetingInput,
  type QuickStartMeetingInput,
  type UpdateMeetingInput,
  type AddParticipantInput,
  type MeetingQueryInput,
} from './meetings.types';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import {
  RequirePermissions,
  Permission,
} from '../common/guards/permissions.guard';

@Controller('meetings')
export class MeetingsController {
  constructor(
    private readonly meetingsService: MeetingsService,
    private readonly transcriptionService: TranscriptionService,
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
    return this.meetingsService.findAll(user.organizationId, query);
  }

  @Get(':id/transcript')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getTranscript(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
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
  async findById(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
    return this.meetingsService.findById(meetingId, user.organizationId);
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(UpdateMeetingSchema)) input: UpdateMeetingInput,
  ) {
    return this.meetingsService.update(meetingId, user.organizationId, input);
  }

  @Delete(':id')
  @RequirePermissions(Permission.MEETING_DELETE)
  async delete(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
    return this.meetingsService.delete(meetingId, user.organizationId);
  }

  @Post(':id/start')
  async startMeeting(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
    return this.meetingsService.startMeeting(meetingId, user.organizationId);
  }

  @Post(':id/end')
  async endMeeting(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
    return this.meetingsService.endMeeting(meetingId, user.organizationId);
  }

  @Post(':id/participants')
  async addParticipant(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body(new ZodValidationPipe(AddParticipantSchema))
    input: AddParticipantInput,
  ) {
    return this.meetingsService.addParticipant(
      meetingId,
      user.organizationId,
      input,
    );
  }

  @Post(':id/regenerate-summary')
  async regenerateSummary(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
    return this.meetingsService.regenerateSummary(
      meetingId,
      user.organizationId,
    );
  }
}
