import { Module, forwardRef } from '@nestjs/common';
import { InngestService } from './inngest.service';
import { InboxClient } from '../common/clients/inbox.client';
import { MeetingsModule } from '../meetings/meetings.module';
import { TranscriptionModule } from '../transcription/transcription.module';

@Module({
  imports: [forwardRef(() => MeetingsModule), forwardRef(() => TranscriptionModule)],
  providers: [InngestService, InboxClient],
  exports: [InngestService, InboxClient],
})
export class InngestModule {}
