import { inngest } from '../inngest.client';
import { meetings, meetingSummaries } from '../../database';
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
        // Step 1: Save transcript from Redis to database
        const transcription = await step.run('transcribe', async () => {
          const result = await deps.transcription.processMeeting(
            meetingId,
            organizationId,
          );
          return result;
        });

        // Step 2: AI Processing (cleanup, summary, embeddings)
        await step.run('ai-processing', async () => {
          if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
            console.log('AI service not available, skipping AI processing');
            return null;
          }

          if (!transcription.fullText?.trim()) {
            console.log('Empty transcript, skipping AI processing');
            return null;
          }

          try {
            const result = await deps.meetingAi.processTranscript(
              transcription.fullText,
            );

            await deps.drizzle.db.insert(meetingSummaries).values({
              transcriptionId: transcription.id,
              summary: result.summary,
              cleanedText: result.cleanedText,
              embedding: result.embedding.length > 0 ? result.embedding : null,
              aiModel: result.aiModel,
              embeddingModel:
                result.embedding.length > 0 ? result.embeddingModel : null,
              processedAt: new Date(),
            });

            console.log(`AI processing completed for meeting ${meetingId}`);
            return result;
          } catch (error) {
            // Log but don't fail - AI processing is non-critical
            console.error('AI processing failed:', error);
            return null;
          }
        });

        // Step 3: Update meeting status to COMPLETED and get meeting info
        const meetingInfo = await step.run('update-status', async () => {
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({ status: 'COMPLETED' })
            .where(eq(meetings.id, meetingId))
            .returning({ title: meetings.title, createdBy: meetings.createdBy });
          return updated;
        });

        // Step 4: Notify user via WebSocket when transcript is ready
        await step.run('notify-user', async () => {
          if (!deps.websocket || !meetingInfo?.createdBy) {
            console.log('WebSocket not available or no createdBy, skipping notification');
            return;
          }

          deps.websocket.emitMeetingStatusChanged(meetingInfo.createdBy, {
            meetingId,
            title: meetingInfo.title || 'Untitled Meeting',
            previousStatus: 'PROCESSING',
            newStatus: 'COMPLETED',
          });
          console.log(`Notified user ${meetingInfo.createdBy} of transcript completion`);
        });

        // Step 5: Notify Task Service to extract tasks (via HTTP)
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
