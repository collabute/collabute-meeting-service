import { Module, forwardRef, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { DeepgramService } from './deepgram.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { XaiRealtimeTranscriptionService } from './xai-realtime-transcription.service';
import { SpeechInputTranscriptionService } from './speech-input-transcription.service';
import {
  REALTIME_TRANSCRIPTION_ACTIVE,
  type LiveTranscriptionProvider,
} from './transcription.types';
import { AudioModule } from '../audio';
import { TranscriptStoreModule } from '../transcript-store';
import { AiModule } from '../ai';

/**
 * Picks the live-transcription provider based on TRANSCRIPTION_PROVIDER env.
 * Both services stay registered so the switch is a restart away.
 */
const realtimeTranscriptionFactory = {
  provide: REALTIME_TRANSCRIPTION_ACTIVE,
  inject: [ConfigService, RealtimeTranscriptionService, XaiRealtimeTranscriptionService],
  useFactory: (
    configService: ConfigService,
    deepgram: RealtimeTranscriptionService,
    xai: XaiRealtimeTranscriptionService,
  ): LiveTranscriptionProvider => {
    const provider = configService.get<'xai' | 'deepgram'>('TRANSCRIPTION_PROVIDER') ?? 'xai';
    new Logger('TranscriptionModule').log(`Realtime transcription provider: ${provider}`);
    return provider === 'deepgram' ? deepgram : xai;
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
