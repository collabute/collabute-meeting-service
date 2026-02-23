import { Module, forwardRef } from '@nestjs/common';
import { TranscriptionService } from './transcription.service';
import { WhisperService } from './whisper.service';
import { DeepgramService } from './deepgram.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import { LoopbackRiskAnalyzerService } from './loopback-risk-analyzer.service';
import { TranscriptMergeService } from './transcript-merge.service';
import { TranscriptDedupeService } from './transcript-dedupe.service';
import { AudioModule } from '../audio';
import { TranscriptStoreModule } from '../transcript-store';

@Module({
  imports: [forwardRef(() => AudioModule), TranscriptStoreModule],
  providers: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    LoopbackRiskAnalyzerService,
    TranscriptMergeService,
    TranscriptDedupeService,
  ],
  exports: [
    TranscriptionService,
    WhisperService,
    DeepgramService,
    RealtimeTranscriptionService,
    LoopbackRiskAnalyzerService,
    TranscriptMergeService,
    TranscriptDedupeService,
  ],
})
export class TranscriptionModule {}
