import { Module, forwardRef } from '@nestjs/common';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { DeepgramService } from './deepgram.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { SpeechInputTranscriptionService } from './speech-input-transcription.service';
import { AudioModule } from '../audio';
import { TranscriptStoreModule } from '../transcript-store';
import { AiModule } from '../ai';

@Module({
  imports: [forwardRef(() => AudioModule), TranscriptStoreModule, AiModule],
  providers: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    SpeechInputTranscriptionService,
  ],
  exports: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    SpeechInputTranscriptionService,
  ],
})
export class TranscriptionModule {}
