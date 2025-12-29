import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UsePipes,
} from '@nestjs/common';
import { MeetingsService } from './meetings.service';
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
  constructor(private readonly meetingsService: MeetingsService) {}

  @Post()
  @UsePipes(new ZodValidationPipe(CreateMeetingSchema))
  async create(
    @CurrentUser() user: RequestUser,
    @Body() input: CreateMeetingInput,
  ) {
    return this.meetingsService.create(user.organizationId, input);
  }

  @Get()
  async findAll(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(MeetingQuerySchema)) query: MeetingQueryInput,
  ) {
    return this.meetingsService.findAll(user.organizationId, query);
  }

  @Get(':id')
  async findById(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
  ) {
    return this.meetingsService.findById(meetingId, user.organizationId);
  }

  @Patch(':id')
  @UsePipes(new ZodValidationPipe(UpdateMeetingSchema))
  async update(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body() input: UpdateMeetingInput,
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
  @UsePipes(new ZodValidationPipe(AddParticipantSchema))
  async addParticipant(
    @CurrentUser() user: RequestUser,
    @Param('id') meetingId: string,
    @Body() input: AddParticipantInput,
  ) {
    return this.meetingsService.addParticipant(
      meetingId,
      user.organizationId,
      input,
    );
  }
}
