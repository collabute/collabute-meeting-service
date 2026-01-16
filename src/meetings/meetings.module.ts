import { Module, forwardRef } from '@nestjs/common';
import { MeetingsController } from './meetings.controller';
import { MeetingsService } from './meetings.service';
import { InngestModule } from '../inngest';
import { TranscriptionModule } from '../transcription';
import { AiModule } from '../ai';

@Module({
  imports: [forwardRef(() => InngestModule), TranscriptionModule, AiModule],
  controllers: [MeetingsController],
  providers: [MeetingsService],
  exports: [MeetingsService],
})
export class MeetingsModule {}
