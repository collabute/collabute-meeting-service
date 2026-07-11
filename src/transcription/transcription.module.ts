import { Module, forwardRef } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { DeepgramService } from './deepgram.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { XaiRealtimeTranscriptionService } from './xai-realtime-transcription.service';
import { SpeechInputTranscriptionService } from './speech-input-transcription.service';
import { selectRealtimeTranscriptionProvider } from './live-provider-selector';
import {
  REALTIME_TRANSCRIPTION_ACTIVE,
  type LiveTranscriptionProvider,
} from './transcription.types';
import { AudioModule } from '../audio/audio.module';
import { TranscriptStoreModule } from '../transcript-store';
import { AiModule } from '../ai';

const realtimeTranscriptionFactory = {
  provide: REALTIME_TRANSCRIPTION_ACTIVE,
  inject: [ConfigService, RealtimeTranscriptionService, XaiRealtimeTranscriptionService],
  useFactory: (
    configService: ConfigService,
    deepgram: RealtimeTranscriptionService,
    xai: XaiRealtimeTranscriptionService,
  ): LiveTranscriptionProvider => {
    return selectRealtimeTranscriptionProvider(
      configService.get<'xai' | 'deepgram'>('TRANSCRIPTION_PROVIDER'),
      deepgram,
      xai,
    );
  },
};

@Module({
  imports: [forwardRef(() => AudioModule), TranscriptStoreModule, AiModule],
  providers: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    XaiRealtimeTranscriptionService,
    SpeechInputTranscriptionService,
    realtimeTranscriptionFactory,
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
