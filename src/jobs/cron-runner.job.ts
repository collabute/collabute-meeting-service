import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { CalendarNotificationService } from '../calendar/calendar-notification.service';

/**
 * Cron entrypoint for the meeting-service.
 *
 * Runs every 5 minutes as its own container with this command: an EventBridge
 * Scheduler task in PROD, a systemd timer on the DEV host (collabute-infra,
 * process `meeting-cron`). Each run boots a standalone Nest application
 * context (no HTTP server, no Inngest), dispatches the enabled task(s), and
 * exits. This intentionally takes the pre-meeting briefing off the Inngest cron.
 *
 * Tasks are selected via the COLLABUTE_CRON_TASKS env var (CSV), matching the
 * gateway's cron-runner convention. Default: `meeting-briefings`.
 */

type SupportedCronTaskName = 'meeting-briefings';

const SUPPORTED_TASKS = new Set<SupportedCronTaskName>(['meeting-briefings']);
const DEFAULT_TASKS: SupportedCronTaskName[] = ['meeting-briefings'];

function getEnabledTasks(): SupportedCronTaskName[] {
  const raw = process.env.COLLABUTE_CRON_TASKS?.trim();
  if (!raw) return DEFAULT_TASKS;

  return raw
    .split(',')
    .map((task) => task.trim())
    .filter((task): task is SupportedCronTaskName =>
      SUPPORTED_TASKS.has(task as SupportedCronTaskName),
    );
}

async function main(): Promise<void> {
  const logger = new Logger('MeetingServiceCron');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  try {
    const tasks = getEnabledTasks();
    logger.log(`Running cron tasks: ${tasks.join(', ') || 'none'}`);

    if (tasks.includes('meeting-briefings')) {
      const service = app.get(CalendarNotificationService);
      const result = await service.dispatchDueBriefings();
      logger.log(`Pre-meeting briefing dispatch complete: ${JSON.stringify(result)}`);
    }
  } finally {
    // Best-effort graceful shutdown; never let a destroy hook turn a successful
    // run into a CRASHED deployment (which ON_FAILURE would retry → double-send).
    try {
      await app.close();
    } catch (error) {
      logger.warn(
        `Shutdown error (ignored): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    // eslint-disable-next-line no-console
    console.error('Meeting service cron failed:', error);
    process.exit(1);
  });
