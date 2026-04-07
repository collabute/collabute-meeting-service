import {
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Post,
  Param,
  Query,
  Body,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { CALENDAR_FRESHNESS } from './calendar.constants';
import { CurrentUser, Public, type RequestUser, ZodValidationPipe } from '../common';
import {
  CalendarEventsQuerySchema,
  type CalendarEventsQueryInput,
  type CalendarEventResponse,
  type CalendarEventsResponse,
  type DismissEventResponse,
  type SyncCalendarResponse,
  type GoogleCalendarWebhookHeaders,
} from './calendar.types';

@Controller('calendar')
export class CalendarController {
  constructor(
    private readonly calendarSyncService: CalendarSyncService,
    private readonly calendarNotificationService: CalendarNotificationService,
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
      title: event.title,
      description: event.description,
      startTime: event.startTime.toISOString(),
      endTime: event.endTime.toISOString(),
      meetingUrl: event.meetingUrl,
      location: event.location,
      attendees: event.attendees,
      isDismissed: event.isDismissed,
    }));

    return { events: mappedEvents, freshness };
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

  /**
   * POST /calendar/webhooks/google
   * Public Google Calendar watch notification endpoint.
   */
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

  /**
   * POST /calendar/internal/register-watch
   * Internal hook called after Google OAuth succeeds.
   */
  @Post('internal/register-watch')
  @Public()
  async registerWatch(
    @Headers('x-internal-service-key') serviceKey: string | undefined,
    @Body() body: { userId?: string; organizationId?: string },
  ): Promise<{ success: boolean }> {
    const expectedKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!expectedKey || serviceKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    if (!body?.userId) {
      throw new HttpException('userId is required', HttpStatus.BAD_REQUEST);
    }

    await this.calendarSyncService.activateCalendarConnection(body.userId, body.organizationId);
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
  ): Promise<{ success: boolean }> {
    const expectedKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!expectedKey || serviceKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    if (!userId) {
      throw new HttpException('x-user-id header required', HttpStatus.BAD_REQUEST);
    }

    await this.calendarSyncService.cleanupUserCalendarData(userId);
    return { success: true };
  }
}
