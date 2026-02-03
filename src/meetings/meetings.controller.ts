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
  UpdateMeetingSchema,
  AddParticipantSchema,
  MeetingQuerySchema,
  type CreateMeetingInput,
  type UpdateMeetingInput,
  type AddParticipantInput,
  type MeetingQueryInput,
} from './meetings.types';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';

@Controller('meetings')
export class MeetingsController {
  constructor(
    private readonly meetingsService: MeetingsService,
    private readonly transcriptionService: TranscriptionService,
  ) {}

  @Post()
  async create(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(CreateMeetingSchema)) input: CreateMeetingInput,
  ) {
    return this.meetingsService.create(user.organizationId, user.id, input);
  }

  @Get()
  async findAll(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(MeetingQuerySchema)) query: MeetingQueryInput,
  ) {
    return this.meetingsService.findAll(user.organizationId, query);
  }

  @Get(':id/transcript')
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
