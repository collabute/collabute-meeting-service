import { Module } from '@nestjs/common';
import { BrowserSpeakerAttributionController } from './browser-speaker-attribution.controller';
import { BrowserSpeakerAttributionService } from './browser-speaker-attribution.service';
import { BROWSER_SPEAKER_ATTRIBUTION } from './browser-speaker-attribution.types';

@Module({
  controllers: [BrowserSpeakerAttributionController],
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
