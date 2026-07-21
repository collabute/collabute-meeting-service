import { Module, forwardRef } from '@nestjs/common';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { DeepgramService } from './deepgram.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { XaiRealtimeTranscriptionService } from './xai-realtime-transcription.service';
import { SpeechInputTranscriptionService } from './speech-input-transcription.service';
import { REALTIME_TRANSCRIPTION_ACTIVE } from './transcription.types';
import { OrganizationAwareRealtimeTranscriptionService } from './organization-aware-realtime-transcription.service';
import { OrganizationTranscriptionPolicyModule } from './organization-transcription-policy.module';
import { AudioModule } from '../audio/audio.module';
import { TranscriptStoreModule } from '../transcript-store';
import { AiModule } from '../ai';

@Module({
  imports: [
    forwardRef(() => AudioModule),
    TranscriptStoreModule,
    AiModule,
    OrganizationTranscriptionPolicyModule,
  ],
  providers: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    XaiRealtimeTranscriptionService,
    OrganizationAwareRealtimeTranscriptionService,
    SpeechInputTranscriptionService,
    {
      provide: REALTIME_TRANSCRIPTION_ACTIVE,
      useExisting: OrganizationAwareRealtimeTranscriptionService,
    },
  ],
  exports: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    XaiRealtimeTranscriptionService,
    SpeechInputTranscriptionService,
    REALTIME_TRANSCRIPTION_ACTIVE,
  ],
})
export class TranscriptionModule {}
