import { Module } from '@nestjs/common';
import { BrowserSpeakerAttributionService } from './browser-speaker-attribution.service';
import { BROWSER_SPEAKER_ATTRIBUTION } from './browser-speaker-attribution.types';

@Module({
  providers: [
    BrowserSpeakerAttributionService,
    {
      provide: BROWSER_SPEAKER_ATTRIBUTION,
      useExisting: BrowserSpeakerAttributionService,
    },
  ],
  exports: [BrowserSpeakerAttributionService, BROWSER_SPEAKER_ATTRIBUTION],
})
export class BrowserSpeakerAttributionModule {}
