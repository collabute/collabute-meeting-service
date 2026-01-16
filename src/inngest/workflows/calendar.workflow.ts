import { inngest } from '../inngest.client';
import type { CalendarSyncService } from '../../calendar/calendar-sync.service';
import type { CalendarNotificationService } from '../../calendar/calendar-notification.service';

export interface CalendarDependencies {
  calendarSync: CalendarSyncService;
  calendarNotification: CalendarNotificationService;
}

/**
 * Cron job that runs every minute to check for and send calendar reminders
 * Sends reminders at 10 minutes and 1 minute before meeting start
 */
export function createCalendarReminderWorkflow(deps: CalendarDependencies) {
  return inngest.createFunction(
    {
      id: 'calendar-reminder-check',
      retries: 1,
    },
    { cron: '* * * * *' }, // Every minute
    async ({ step, logger }) => {
      const result = await step.run('check-and-send-reminders', async () => {
        return deps.calendarNotification.checkAndSendReminders();
      });

      logger.info('Calendar reminder check completed', {
        sent10min: result.sent10min,
        sent1min: result.sent1min,
        errors: result.errors.length,
      });

      return result;
    },
  );
}

/**
 * Cron job that runs every 2 hours to sync calendar events from Google
 * Fetches new/updated events for users who need syncing
 */
export function createCalendarSyncWorkflow(deps: CalendarDependencies) {
  return inngest.createFunction(
    {
      id: 'calendar-sync',
      retries: 2,
    },
    { cron: '0 */2 * * *' }, // Every 2 hours
    async ({ step, logger }) => {
      // Get users who need syncing
      const usersToSync = await step.run('get-users-needing-sync', async () => {
        return deps.calendarSync.getUsersNeedingSync();
      });

      logger.info(`Found ${usersToSync.length} users needing calendar sync`);

      // Sync each user's calendar
      const results = await step.run('sync-calendars', async () => {
        const syncResults: Array<{
          userId: string;
          synced: number;
          errors: number;
        }> = [];

        for (const user of usersToSync) {
          try {
            const result = await deps.calendarSync.syncUserCalendar(
              user.userId,
              user.organizationId ?? undefined,
            );
            syncResults.push({
              userId: user.userId,
              synced: result.synced,
              errors: result.errors.length,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Unknown error';
            logger.error(
              `Failed to sync calendar for user ${user.userId}: ${message}`,
            );
            syncResults.push({
              userId: user.userId,
              synced: 0,
              errors: 1,
            });
          }
        }

        return syncResults;
      });

      const totalSynced = results.reduce((sum, r) => sum + r.synced, 0);
      const totalErrors = results.reduce((sum, r) => sum + r.errors, 0);

      logger.info('Calendar sync completed', {
        usersProcessed: results.length,
        totalEventsSynced: totalSynced,
        totalErrors,
      });

      return {
        usersProcessed: results.length,
        totalEventsSynced: totalSynced,
        totalErrors,
        details: results,
      };
    },
  );
}
