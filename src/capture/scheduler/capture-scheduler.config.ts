import type { CaptureSchedulerConfig } from './capture-scheduler.types';

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function captureSchedulerConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CaptureSchedulerConfig {
  return {
    enabled: env.MEETING_CAPTURE_ENABLED === 'true',
    scheduledMinimumLeadSeconds: positive(env.MEETING_CAPTURE_SCHEDULE_LEAD_SECONDS, 600),
    dispatchWindowSeconds: positive(env.MEETING_CAPTURE_DISPATCH_WINDOW_SECONDS, 900),
  };
}
