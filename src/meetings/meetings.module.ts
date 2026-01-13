import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { MeetingsService } from './meetings.service';
import { InngestModule } from '../inngest';
import { TranscriptionModule } from '../transcription';

@Module({
  imports: [forwardRef(() => InngestModule), TranscriptionModule],
  controllers: [MeetingsController],
  providers: [MeetingsService],
  exports: [MeetingsService],
})
export class MeetingsModule {}
