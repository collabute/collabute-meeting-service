import { forwardRef, Module } from '@nestjs/common';
import { CaptureModule } from '../capture.module';
import { CaptureApiController } from './capture-api.controller';
import { DrizzleCaptureApiRepository } from './capture-api.repository';
import { CaptureApiService } from './capture-api.service';
import {
  CAPTURE_API_CONFIG,
  CAPTURE_API_REPOSITORY,
  CAPTURE_ENTITLEMENT_RESOLVER,
  captureApiConfigFromEnv,
} from './capture-api.types';
import { GatewayCaptureEntitlementResolver } from './gateway-capture-entitlement.resolver';
import { BrowserSpeakerAttributionModule } from '../../speaker-attribution/browser-speaker-attribution.module';

function validatedCaptureApiConfig() {
  const config = captureApiConfigFromEnv();
  if (config.enabled && (!process.env.API_GATEWAY_URL || !process.env.INTERNAL_SERVICE_KEY)) {
    throw new Error(
      'MEETING_CAPTURE_ENABLED requires API_GATEWAY_URL and INTERNAL_SERVICE_KEY for fail-closed entitlement checks',
    );
  }
  return config;
}

@Module({
  imports: [forwardRef(() => CaptureModule), BrowserSpeakerAttributionModule],
  controllers: [CaptureApiController],
  providers: [
    CaptureApiService,
    DrizzleCaptureApiRepository,
    GatewayCaptureEntitlementResolver,
    { provide: CAPTURE_API_REPOSITORY, useExisting: DrizzleCaptureApiRepository },
    { provide: CAPTURE_ENTITLEMENT_RESOLVER, useExisting: GatewayCaptureEntitlementResolver },
    { provide: CAPTURE_API_CONFIG, useFactory: validatedCaptureApiConfig },
  ],
  exports: [CaptureApiService],
})
export class CaptureApiModule {}
