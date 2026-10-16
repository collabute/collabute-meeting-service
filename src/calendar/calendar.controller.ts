import {
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Post,
  Put,
  Param,
  Query,
  Body,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { MeetingPrepService } from './meeting-prep.service';
import { MeetingPrepReportService } from '../briefing';
import { CALENDAR_FRESHNESS } from './calendar.constants';
import { CurrentUser, Public, type RequestUser, ZodValidationPipe } from '../common';
import {
  CalendarEventsQuerySchema,
  PreparePrepReportSchema,
  AnswerPrepQuestionSchema,
  type CalendarEventsQueryInput,
  type PreparePrepReportInput,
  type AnswerPrepQuestionInput,
  type CalendarEventResponse,
  type CalendarEventsResponse,
  type DismissEventResponse,
  type SyncCalendarResponse,
  type GoogleCalendarWebhookHeaders,
  type MicrosoftCalendarWebhookPayload,
} from './calendar.types';
import type { CalendarProvider } from '../database';

const CALENDAR_PROVIDERS: readonly CalendarProvider[] = [
  'google',
  'outlook',
  'caldav',
  'calendly',
  'calcom',
];

@Controller('calendar')
export class CalendarController {
  constructor(
    private readonly calendarSyncService: CalendarSyncService,
    private readonly calendarNotificationService: CalendarNotificationService,
    private readonly prepReports: MeetingPrepReportService,
    private readonly meetingPrep: MeetingPrepService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Get upcoming calendar events for the authenticated user
   */
  @Get('events')
  async getEvents(
    @CurrentUser() user: RequestUser,
    @Query(new ZodValidationPipe(CalendarEventsQuerySchema))
    query: CalendarEventsQueryInput,
  ): Promise<CalendarEventsResponse> {
    const freshness = await this.calendarSyncService.ensureFreshCalendar(
      user.id,
      user.organizationId,
      {
        maxStalenessMs: CALENDAR_FRESHNESS.generalMaxStalenessMs,
        reason: 'calendar-events-read',
        renewWatch: true,
      },
    );

    const events = await this.calendarNotificationService.getUpcomingEventsForUser(
      user.id,
      query.hoursAhead,
    );

    const mappedEvents: CalendarEventResponse[] = events.map((event) => ({
      id: event.id,
      provider: event.provider,
      title: event.title,
      description: event.description,
      startTime: event.startTime.toISOString(),
      endTime: event.endTime.toISOString(),
      meetingUrl: event.meetingUrl,
      sourceUrl: event.sourceUrl,
      location: event.location,
      attendees: event.attendees,
      attendeeProfiles: event.attendeeProfiles ?? null,
      isDismissed: event.isDismissed,
      prep: event.prep ?? null,
      ...(event.booking ? { booking: event.booking } : {}),
    }));

    return { events: mappedEvents, freshness };
  }

  @Get('events/:eventId/prep-report')
  async getPrepReport(@CurrentUser() user: RequestUser, @Param('eventId') eventId: string) {
    const report = await this.prepReports.findByCalendarEvent({
      organizationId: user.organizationId,
      userId: user.id,
      calendarEventId: eventId,
    });
    return { report };
  }

  @Post('events/:eventId/prep-report')
  async preparePrepReport(
    @CurrentUser() user: RequestUser,
    @Param('eventId') eventId: string,
    @Body(new ZodValidationPipe(PreparePrepReportSchema)) body: PreparePrepReportInput,
  ) {
    const report = await this.meetingPrep.prepareNow({
      organizationId: user.organizationId,
      userId: user.id,
      calendarEventId: eventId,
      regenerate: body.regenerate,
    });
    return { report };
  }

  @Put('events/:eventId/prep-report/answer')
  async answerPrepQuestion(
    @CurrentUser() user: RequestUser,
    @Param('eventId') eventId: string,
    @Body(new ZodValidationPipe(AnswerPrepQuestionSchema)) body: AnswerPrepQuestionInput,
  ) {
    const report = await this.meetingPrep.answerFromDesktop({
      organizationId: user.organizationId,
      userId: user.id,
      calendarEventId: eventId,
      answer: body.answer,
    });
    return { report };
  }

  /**
   * Dismiss a calendar event (won't show reminders)
   */
  @Post('events/:id/dismiss')
  async dismissEvent(
    @CurrentUser() user: RequestUser,
    @Param('id') eventId: string,
  ): Promise<DismissEventResponse> {
    const success = await this.calendarSyncService.dismissEvent(eventId, user.id);
    return { success };
  }

  /**
   * Manually trigger a calendar sync for the authenticated user
   */
  @Post('sync')
  async syncCalendar(@CurrentUser() user: RequestUser): Promise<SyncCalendarResponse> {
    const result = await this.calendarSyncService.syncUserCalendar(user.id, user.organizationId);

    return {
      success: result.errors.length === 0,
      synced: result.synced,
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      errors: result.errors,
      freshness: result.freshness,
    };
  }

  @Post('webhooks/google')
  @Public()
  async handleGoogleWebhook(
    @Headers('x-goog-channel-id') channelId: string | undefined,
    @Headers('x-goog-resource-id') resourceId: string | undefined,
    @Headers('x-goog-resource-uri') resourceUri: string | undefined,
    @Headers('x-goog-channel-token') channelToken: string | undefined,
    @Headers('x-goog-resource-state') resourceState: string | undefined,
    @Headers('x-goog-message-number') messageNumber: string | undefined,
  ): Promise<{ success: boolean; queued: boolean }> {
    const headers: GoogleCalendarWebhookHeaders = {
      channelId,
      resourceId,
      resourceUri,
      channelToken,
      resourceState,
      messageNumber,
    };

    const result = await this.calendarSyncService.handleGoogleWebhookNotification(headers);
    return {
      success: result.accepted,
      queued: result.queued,
    };
  }

  @Post('webhooks/microsoft')
  @Public()
  async handleMicrosoftWebhook(
    @Query('validationToken') validationToken: string | undefined,
    @Body() body: MicrosoftCalendarWebhookPayload,
  ): Promise<string | { success: boolean; queued: boolean }> {
    if (validationToken) {
      return validationToken;
    }

    return this.calendarSyncService.handleMicrosoftWebhookNotification(body);
  }

  @Post('internal/register-watch')
  @Public()
  async registerWatch(
    @Headers('x-internal-service-key') serviceKey: string | undefined,
    @Body()
    body: { userId?: string; organizationId?: string | null; provider?: CalendarProvider },
  ): Promise<{ success: boolean }> {
    const expectedKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!expectedKey || serviceKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    if (!body?.userId) {
      throw new HttpException('userId is required', HttpStatus.BAD_REQUEST);
    }
    if (body.provider && !CALENDAR_PROVIDERS.includes(body.provider)) {
      throw new HttpException('Unsupported calendar provider', HttpStatus.BAD_REQUEST);
    }

    await this.calendarSyncService.activateCalendarConnection(
      body.userId,
      body.organizationId ?? undefined,
      body.provider ?? 'google',
    );
    return { success: true };
  }

  /**
   * POST /calendar/internal/cleanup
   * Internal endpoint: remove all calendar data for a user on Google OAuth disconnect.
   * Authenticated via x-internal-service-key header.
   */
  @Post('internal/cleanup')
  @Public()
  async cleanupUserData(
    @Headers('x-internal-service-key') serviceKey: string | undefined,
    @Headers('x-user-id') userId: string | undefined,
    @Body()
    body: { userId?: string; provider?: CalendarProvider; accountId?: string } | undefined,
  ): Promise<{ success: boolean }> {
    const expectedKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!expectedKey || serviceKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    const targetUserId = body?.userId ?? userId;
    if (!targetUserId) {
      throw new HttpException('x-user-id header required', HttpStatus.BAD_REQUEST);
    }
    if (body?.provider && !CALENDAR_PROVIDERS.includes(body.provider)) {
      throw new HttpException('Unsupported calendar provider', HttpStatus.BAD_REQUEST);
    }

    await this.calendarSyncService.cleanupUserCalendarData(targetUserId, body?.provider, {
      accountId: body?.accountId,
    });
    return { success: true };
  }
}
