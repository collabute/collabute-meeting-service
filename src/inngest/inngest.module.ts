import { Module, forwardRef } from '@nestjs/common';
import { InngestService } from './inngest.service';
import { InboxClient } from '../common/clients/inbox.client';
import { MeetingsModule } from '../meetings';
import { TranscriptionModule } from '../transcription';

@Module({
  imports: [
    forwardRef(() => MeetingsModule),
    forwardRef(() => TranscriptionModule),
  ],
  providers: [InngestService, InboxClient],
  exports: [InngestService, InboxClient],
})
export class InngestModule {}
