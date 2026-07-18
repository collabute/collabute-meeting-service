import { Module } from '@nestjs/common';
import { MeetingAccessService } from './services/meeting-access.service';

@Module({
  providers: [MeetingAccessService],
  exports: [MeetingAccessService],
})
export class MeetingAccessModule {}
