import { Controller, Get, Post, Param, Query } from '@nestjs/common';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import {
  CalendarEventsQuerySchema,
  type CalendarEventsQueryInput,
  type CalendarEventResponse,
  type CalendarEventsResponse,
  type DismissEventResponse,
  type SyncCalendarResponse,
} from './calendar.types';

@Controller('calendar')
export class CalendarController {
  constructor(
    private readonly calendarSyncService: CalendarSyncService,
    private readonly calendarNotificationService: CalendarNotificationService,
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
    const events =
      await this.calendarNotificationService.getUpcomingEventsForUser(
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

    return { events: mappedEvents };
  }

  /**
   * Dismiss a calendar event (won't show reminders)
   */
  @Post('events/:id/dismiss')
  async dismissEvent(
    @CurrentUser() user: RequestUser,
    @Param('id') eventId: string,
  ): Promise<DismissEventResponse> {
    const success = await this.calendarSyncService.dismissEvent(
      eventId,
      user.id,
    );
    return { success };
  }

  /**
   * Manually trigger a calendar sync for the authenticated user
   */
  @Post('sync')
  async syncCalendar(
    @CurrentUser() user: RequestUser,
  ): Promise<SyncCalendarResponse> {
    const result = await this.calendarSyncService.syncUserCalendar(
      user.id,
      user.organizationId,
    );

    return {
      success: result.errors.length === 0,
      synced: result.synced,
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      errors: result.errors,
    };
  }
}
