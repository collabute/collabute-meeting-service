import { Module, forwardRef } from '@nestjs/common';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { DeepgramService } from './deepgram.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { SpeechInputTranscriptionService } from './speech-input-transcription.service';
import { SpeakerNamingService } from './speaker-naming.service';
import { RoomSpeakerRelabelService } from './room-speaker-relabel.service';
import { LiveSpeakerNamingService } from './live-speaker-naming.service';
import { REALTIME_TRANSCRIPTION_ACTIVE } from './transcription.types';
import { OrganizationAwareRealtimeTranscriptionService } from './organization-aware-realtime-transcription.service';
import { OrganizationTranscriptionPolicyModule } from './organization-transcription-policy.module';
import { AudioModule } from '../audio/audio.module';
import { TranscriptStoreModule } from '../transcript-store';
import { AiModule } from '../ai';
import { BrowserSpeakerAttributionModule } from '../speaker-attribution/browser-speaker-attribution.module';
import { SonioxRealtimeTranscriptionService } from './soniox-realtime-transcription.service';

@Module({
  imports: [
    forwardRef(() => AudioModule),
    TranscriptStoreModule,
    AiModule,
    BrowserSpeakerAttributionModule,
    OrganizationTranscriptionPolicyModule,
  ],
  providers: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    SonioxRealtimeTranscriptionService,
    OrganizationAwareRealtimeTranscriptionService,
    SpeechInputTranscriptionService,
    SpeakerNamingService,
    RoomSpeakerRelabelService,
    LiveSpeakerNamingService,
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
    SonioxRealtimeTranscriptionService,
    SpeechInputTranscriptionService,
    REALTIME_TRANSCRIPTION_ACTIVE,
    LiveSpeakerNamingService,
  ],
})
export class TranscriptionModule {}
