import { Module } from '@nestjs/common';
import { BrowserSpeakerAttributionController } from './browser-speaker-attribution.controller';
import { BrowserSpeakerAttributionService } from './browser-speaker-attribution.service';
import { BROWSER_SPEAKER_ATTRIBUTION } from './browser-speaker-attribution.types';
import { ScreenSpeakerAttributionService } from './screen-speaker-attribution.service';

@Module({
  controllers: [BrowserSpeakerAttributionController],
  providers: [
    BrowserSpeakerAttributionService,
    ScreenSpeakerAttributionService,
    {
      provide: BROWSER_SPEAKER_ATTRIBUTION,
      useExisting: BrowserSpeakerAttributionService,
    },
  ],
  exports: [
    BrowserSpeakerAttributionService,
    ScreenSpeakerAttributionService,
    BROWSER_SPEAKER_ATTRIBUTION,
  ],
})
export class BrowserSpeakerAttributionModule {}
