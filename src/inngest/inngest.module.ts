import { Module, forwardRef } from '@nestjs/common';
import { InngestService } from './inngest.service';
import { MeetingsModule } from '../meetings';
import { TranscriptionModule } from '../transcription';

@Module({
  imports: [
    forwardRef(() => MeetingsModule),
    forwardRef(() => TranscriptionModule),
  ],
  providers: [InngestService],
  exports: [InngestService],
})
export class InngestModule {}
