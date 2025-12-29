import { Module, forwardRef } from '@nestjs/common';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { AudioModule } from '../audio';

@Module({
  imports: [forwardRef(() => AudioModule)],
  providers: [
    TranscriptionService,
    WhisperService,
    RealtimeTranscriptionService,
  ],
  exports: [TranscriptionService, RealtimeTranscriptionService],
})
export class TranscriptionModule {}
