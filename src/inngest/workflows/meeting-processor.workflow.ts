import { inngest } from '../inngest.client';
import { meetings } from '../../database';
import { eq } from 'drizzle-orm';
import type { MeetingProcessingResult } from '../inngest.types';
import type { InngestDependencies } from '../inngest.functions';

export function createMeetingProcessorWorkflow(deps: InngestDependencies) {
  return inngest.createFunction(
    {
      id: 'process-meeting',
      concurrency: {
        key: 'event.data.organizationId',
        limit: 5,
      },
      retries: 3,
    },
    { event: 'meeting/processing.started' },
    async ({ event, step }): Promise<MeetingProcessingResult> => {
      const { meetingId, organizationId } = event.data;

      try {
        // Step 1: Transcribe the meeting
        const transcription = await step.run('transcribe', async () => {
          const result = await deps.transcription.processMeeting(
            meetingId,
            organizationId,
          );
          return result;
        });

        // Step 2: Update meeting status to COMPLETED
        await step.run('update-status', async () => {
          await deps.drizzle.db
            .update(meetings)
            .set({ status: 'COMPLETED' })
            .where(eq(meetings.id, meetingId));
        });

        // Step 3: Notify Task Service to extract tasks (via HTTP)
        await step.run('notify-task-service', async () => {
          const taskServiceUrl = process.env.TASK_SERVICE_URL;
          if (taskServiceUrl && transcription.fullText) {
            try {
              await fetch(`${taskServiceUrl}/internal/tasks/extract`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-internal-service-key':
                    process.env.INTERNAL_SERVICE_KEY || '',
                },
                body: JSON.stringify({
                  meetingId,
                  organizationId,
                  transcription: transcription.fullText,
                }),
              });
            } catch (error) {
              // Log but don't fail the workflow if task service is unavailable
              console.error('Failed to notify task service:', error);
            }
          }
        });

        return {
          meetingId,
          transcriptionId: transcription.id,
          status: 'completed',
        };
      } catch (error) {
        // Mark meeting as failed
        await step.run('mark-failed', async () => {
          await deps.drizzle.db
            .update(meetings)
            .set({ status: 'FAILED' })
            .where(eq(meetings.id, meetingId));
        });

        return {
          meetingId,
          transcriptionId: null,
          status: 'failed',
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  );
}
