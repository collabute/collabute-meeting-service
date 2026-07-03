import { inngest } from '../inngest.client';
import {
  meetings,
  transcriptions,
  transcriptionSegments,
  meetingDetectedActions,
} from '../../database';
import { eq } from 'drizzle-orm';
import type { InngestDependencies } from '../inngest.functions';

/**
 * Cron job that runs every 10 minutes to run incremental action detection on
 * all currently-recording (IN_PROGRESS) meetings.
 *
 * For each meeting it:
 *   1. Resolves the transcription (if any).
 *   2. Loads transcript segments.
 *   3. Fetches quotes already detected to pass as excludeQuotes (dedup).
 *   4. Calls ActionDetectorService.detectActions with fromLivePass: true.
 *
 * A failure on one meeting is caught, logged, and does NOT abort the others.
 */
export function createLiveActionDetectionWorkflow(deps: InngestDependencies) {
  return inngest.createFunction(
    {
      id: 'live-action-detection',
      retries: 0,
    },
    { cron: '*/10 * * * *' },
    async ({ step, logger }) => {
      if (!deps.actionDetector?.isAvailable()) {
        logger.info('ActionDetectorService unavailable; skipping live action detection pass');
        return { skipped: true };
      }

      // Query all IN_PROGRESS meetings.
      const recordingMeetings = await step.run('find-recording-meetings', async () => {
        return deps.drizzle.db
          .select({
            id: meetings.id,
            organizationId: meetings.organizationId,
          })
          .from(meetings)
          .where(eq(meetings.status, 'IN_PROGRESS'));
      });

      logger.info(`Live action detection: found ${recordingMeetings.length} recording meeting(s)`);

      const results: Array<{ meetingId: string; detected: number; error?: string }> = [];

      for (const meeting of recordingMeetings) {
        const result = await step.run(
          `detect-actions-live-${meeting.id}`,
          async (): Promise<{ meetingId: string; detected: number; error?: string }> => {
            try {
              // Resolve transcription for this meeting.
              const [transcription] = await deps.drizzle.db
                .select({ id: transcriptions.id, fullText: transcriptions.fullText })
                .from(transcriptions)
                .where(eq(transcriptions.meetingId, meeting.id));

              if (!transcription || !transcription.fullText?.trim()) {
                logger.info(
                  `No transcription yet for meeting ${meeting.id}; skipping`,
                );
                return { meetingId: meeting.id, detected: 0 };
              }

              // Load segments (same query as the processor's detect-smart-actions step).
              const segments = await deps.drizzle.db
                .select({
                  id: transcriptionSegments.id,
                  text: transcriptionSegments.text,
                  startTime: transcriptionSegments.startTime,
                  endTime: transcriptionSegments.endTime,
                  speakerLabel: transcriptionSegments.speakerLabel,
                })
                .from(transcriptionSegments)
                .where(eq(transcriptionSegments.transcriptionId, transcription.id));

              // Fetch existing spanQuotes for dedup.
              const existingActions = await deps.drizzle.db
                .select({ spanQuote: meetingDetectedActions.spanQuote })
                .from(meetingDetectedActions)
                .where(eq(meetingDetectedActions.meetingId, meeting.id));

              const excludeQuotes = existingActions
                .map((a) => a.spanQuote)
                .filter((q): q is string => Boolean(q));

              const actions = await deps.actionDetector!.detectActions({
                meetingId: meeting.id,
                transcriptionId: transcription.id,
                organizationId: meeting.organizationId,
                fullText: transcription.fullText,
                segments,
                fromLivePass: true,
                excludeQuotes,
              });

              logger.info(
                `Live action detection: detected ${actions.length} new action(s) for meeting ${meeting.id}`,
              );
              return { meetingId: meeting.id, detected: actions.length };
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              logger.error(
                `Live action detection failed for meeting ${meeting.id}: ${message}`,
              );
              return { meetingId: meeting.id, detected: 0, error: message };
            }
          },
        );

        results.push(result);
      }

      return { processed: results.length, results };
    },
  );
}
