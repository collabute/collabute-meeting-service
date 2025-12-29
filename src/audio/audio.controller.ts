import { Controller, Post, Get, Param, Body } from '@nestjs/common';
import { AudioService } from './audio.service';
import { CurrentUser, type RequestUser } from '../common';

@Controller('meetings/:meetingId/audio')
export class AudioController {
  constructor(private readonly audioService: AudioService) {}

  @Post('chunks')
  async uploadChunk(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
    @Body()
    data: {
      sequenceNumber: number;
      data: string;
      mimeType: string;
      duration: number;
      startTime: number;
      endTime: number;
    },
  ) {
    return this.audioService.uploadChunk(meetingId, user.organizationId, data);
  }

  @Get('chunks')
  async getChunks(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
  ) {
    return this.audioService.getChunks(meetingId, user.organizationId);
  }
}
