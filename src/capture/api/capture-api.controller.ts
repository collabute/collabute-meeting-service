import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../../common';
import {
  Permission,
  RequireAdminOrOwner,
  RequirePermissions,
} from '../../common/guards/permissions.guard';
import { CaptureApiException } from './capture-api.error';
import {
  BrowserCaptureSchema,
  BrowserSpeakerSessionBindSchema,
  BrowserSpeakerSessionResolveSchema,
  BrowserSpeakerObservationsSchema,
  CaptureIdSchema,
  CaptureConsentAcceptSchema,
  CapturePolicyUpdateSchema,
  IdempotencyKeySchema,
  ManualCaptureSchema,
  UpcomingCaptureQuerySchema,
  type CapturePolicyUpdateInput,
  type BrowserCaptureInput,
  type BrowserSpeakerObservationsInput,
  type BrowserSpeakerSessionBindInput,
  type BrowserSpeakerSessionResolveInput,
  type ManualCaptureInput,
  type UpcomingCaptureQuery,
} from './capture-api.schemas';
import { CaptureApiService } from './capture-api.service';
import {
  BROWSER_SPEAKER_ATTRIBUTION,
  type BrowserSpeakerAttribution,
} from '../../speaker-attribution/browser-speaker-attribution.types';

@Controller('meeting-capture')
export class CaptureApiController {
  constructor(
    private readonly captureApi: CaptureApiService,
    @Inject(BROWSER_SPEAKER_ATTRIBUTION)
    private readonly browserSpeakerAttribution: BrowserSpeakerAttribution,
  ) {}

  @Get('policy')
  @RequirePermissions(Permission.MEETING_CAPTURE_VIEW)
  getEffectivePolicy(@CurrentUser() user: RequestUser) {
    return this.captureApi.getEffectivePolicy(user);
  }

  @Get('readiness')
  @RequirePermissions(Permission.MEETING_CAPTURE_VIEW)
  getReadiness(@CurrentUser() user: RequestUser) {
    return this.captureApi.getPublicReadiness(user);
  }

  @Post('consent/accept')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 3, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  acceptConsent(
    @CurrentUser() user: RequestUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(CaptureConsentAcceptSchema)) _input: Record<string, never>,
  ) {
    return this.captureApi.acceptCurrentDisclosure(
      user,
      this.requireIdempotencyKey(idempotencyKey),
    );
  }

  @Put('policy')
  @Throttle({ short: { limit: 5, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  updateEffectivePolicy(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(CapturePolicyUpdateSchema)) input: CapturePolicyUpdateInput,
  ) {
    return this.captureApi.updateEffectivePolicy(user, { ...input, scope: 'USER' });
  }

  @Put('policy/organization')
  @Throttle({ short: { limit: 5, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_MANAGE)
  @RequireAdminOrOwner()
  updateOrganizationPolicy(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(CapturePolicyUpdateSchema)) input: CapturePolicyUpdateInput,
  ) {
    return this.captureApi.updateEffectivePolicy(user, { ...input, scope: 'ORGANIZATION' });
  }

  @Get('upcoming')
  @RequirePermissions(Permission.MEETING_CAPTURE_VIEW)
  listUpcoming(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(UpcomingCaptureQuerySchema)) query: UpcomingCaptureQuery,
  ) {
    return this.captureApi.listUpcoming(user, query.limit);
  }

  @Post('manual')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ short: { limit: 3, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  createManual(
    @CurrentUser() user: RequestUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(ManualCaptureSchema)) input: ManualCaptureInput,
  ) {
    return this.captureApi.createManual(user, this.requireIdempotencyKey(idempotencyKey), input);
  }

  @Post('browser')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ short: { limit: 12, ttl: 60_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  createBrowser(
    @CurrentUser() user: RequestUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(BrowserCaptureSchema)) input: BrowserCaptureInput,
  ) {
    return this.captureApi.createBrowser(user, this.requireIdempotencyKey(idempotencyKey), input);
  }

  @Post('browser/speaker-observations')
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

  @Post('browser/speaker-sessions/resolve')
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

  @Post('browser/speaker-sessions/:sessionId/bind')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  bindBrowserSpeakerSession(
    @CurrentUser() user: RequestUser,
    @Param('sessionId', new ZodValidationPipe(CaptureIdSchema)) sessionId: string,
    @Body(new ZodValidationPipe(BrowserSpeakerSessionBindSchema))
    input: BrowserSpeakerSessionBindInput,
  ) {
    return this.browserSpeakerAttribution.bindSession(user, sessionId, input);
  }

  @Get('commands/:commandId')
  @RequirePermissions(Permission.MEETING_CAPTURE_VIEW)
  getCommand(
    @CurrentUser() user: RequestUser,
    @Param('commandId', new ZodValidationPipe(CaptureIdSchema)) commandId: string,
  ) {
    return this.captureApi.getCommand(user, commandId);
  }

  @Get(':captureId')
  @RequirePermissions(Permission.MEETING_CAPTURE_VIEW)
  getCapture(
    @CurrentUser() user: RequestUser,
    @Param('captureId', new ZodValidationPipe(CaptureIdSchema)) captureId: string,
  ) {
    return this.captureApi.getCapture(user, captureId);
  }

  @Post(':captureId/cancel')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ short: { limit: 5, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  cancel(
    @CurrentUser() user: RequestUser,
    @Param('captureId', new ZodValidationPipe(CaptureIdSchema)) captureId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.captureApi.cancel(user, captureId, this.requireIdempotencyKey(idempotencyKey));
  }

  @Post(':captureId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ short: { limit: 5, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  retry(
    @CurrentUser() user: RequestUser,
    @Param('captureId', new ZodValidationPipe(CaptureIdSchema)) captureId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.captureApi.retry(user, captureId, this.requireIdempotencyKey(idempotencyKey));
  }

  @Post(':captureId/rejoin')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ short: { limit: 5, ttl: 1_000 } })
  @RequirePermissions(Permission.MEETING_CAPTURE_USE)
  rejoin(
    @CurrentUser() user: RequestUser,
    @Param('captureId', new ZodValidationPipe(CaptureIdSchema)) captureId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.captureApi.rejoin(user, captureId, this.requireIdempotencyKey(idempotencyKey));
  }

  @Get(':captureId/notes')
  @RequirePermissions(Permission.MEETING_CAPTURE_VIEW)
  getNotes(
    @CurrentUser() user: RequestUser,
    @Param('captureId', new ZodValidationPipe(CaptureIdSchema)) captureId: string,
  ) {
    return this.captureApi.getNotes(user, captureId);
  }

  private requireIdempotencyKey(value: string | undefined): string {
    const parsed = IdempotencyKeySchema.safeParse(value);
    if (!parsed.success) {
      throw new CaptureApiException(
        'CAPTURE_INVALID_REQUEST',
        'invalid',
        'A trimmed 8–128 character Idempotency-Key header is required.',
      );
    }
    return parsed.data;
  }
}
