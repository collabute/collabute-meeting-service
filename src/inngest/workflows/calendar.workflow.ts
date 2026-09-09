import { cron } from 'inngest';
import { inngest } from '../inngest.client';
import type { CalendarSyncService } from '../../calendar/calendar-sync.service';
import type { CalendarNotificationService } from '../../calendar/calendar-notification.service';

export interface CalendarDependencies {
  calendarSync: CalendarSyncService;
  calendarNotification: CalendarNotificationService;
}

// The every-minute calendar-reminder-check cron moved in-process to
// ScheduledJobsService (@nestjs/schedule) — its tick volume alone dominated
// the Inngest plan quota.

/**
 * Cron job that runs every 2 hours to sync calendar events from Google
 * Fetches new/updated events for users who need syncing
 */
export function createCalendarSyncWorkflow(deps: CalendarDependencies) {
  return inngest.createFunction(
    {
      id: 'calendar-sync',
      retries: 2,
      checkpointing: false,
      triggers: [cron('0 */2 * * *')],
    },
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
              user.provider,
            );
            syncResults.push({
              userId: user.userId,
              synced: result.synced,
              errors: result.errors.length,
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`Failed to sync calendar for user ${user.userId}: ${message}`);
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
