import { Body, Controller, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import { Permission, RequirePermissions } from '../common/guards/permissions.guard';
import {
  BrowserSpeakerObservationIdSchema,
  BrowserSpeakerObservationsSchema,
  BrowserSpeakerSessionBindSchema,
  BrowserSpeakerSessionResolveSchema,
  type BrowserSpeakerObservationsInput,
  type BrowserSpeakerSessionBindInput,
  type BrowserSpeakerSessionResolveInput,
} from './browser-speaker-attribution.schemas';
import {
  BROWSER_SPEAKER_ATTRIBUTION,
  type BrowserSpeakerAttribution,
} from './browser-speaker-attribution.types';

/**
 * Browser Companion reports who is speaking in a Google Meet tab so the
 * desktop app's on-device recording can label participants. The routes keep
 * their historical `meeting-capture/browser/*` paths for existing clients.
 */
@Controller('meeting-capture/browser')
export class BrowserSpeakerAttributionController {
  constructor(
    @Inject(BROWSER_SPEAKER_ATTRIBUTION)
    private readonly browserSpeakerAttribution: BrowserSpeakerAttribution,
  ) {}

  @Post('speaker-observations')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ short: { limit: 30, ttl: 60_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  ingestBrowserSpeakerObservations(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(BrowserSpeakerObservationsSchema))
    input: BrowserSpeakerObservationsInput,
  ) {
    return this.browserSpeakerAttribution.ingest(user, input);
  }

  @Post('speaker-sessions/resolve')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  resolveBrowserSpeakerSession(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(BrowserSpeakerSessionResolveSchema))
    input: BrowserSpeakerSessionResolveInput,
  ) {
    return this.browserSpeakerAttribution.resolveActiveSession(user, input);
  }

  @Post('speaker-sessions/:sessionId/bind')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  bindBrowserSpeakerSession(
    @CurrentUser() user: RequestUser,
    @Param('sessionId', new ZodValidationPipe(BrowserSpeakerObservationIdSchema))
    sessionId: string,
    @Body(new ZodValidationPipe(BrowserSpeakerSessionBindSchema))
    input: BrowserSpeakerSessionBindInput,
  ) {
    return this.browserSpeakerAttribution.bindSession(user, sessionId, input);
  }
}
