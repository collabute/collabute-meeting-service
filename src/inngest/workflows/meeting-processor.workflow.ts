import { inngest } from '../inngest.client';
import {
  meetings,
  meetingSummaries,
  meetingParticipants,
  transcriptionSegments,
} from '../../database';
import { eq } from 'drizzle-orm';
import type { MeetingProcessingResult } from '../inngest.types';
import type { InngestDependencies } from '../inngest.functions';
import type { MeetingQualityResult } from '../../meetings/services/quality-analyzer.service';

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

        // Step 2: Get current meeting info (calendar event title as fallback)
        const currentMeeting = await step.run('get-meeting-info', async () => {
          const [meeting] = await deps.drizzle.db
            .select({ title: meetings.title, createdBy: meetings.createdBy })
            .from(meetings)
            .where(eq(meetings.id, meetingId));
          return meeting;
        });

        // Step 3: AI Processing (cleanup, summary, title, embeddings)
        const aiResult = await step.run('ai-processing', async () => {
          if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
            console.log('AI service not available, skipping AI processing');
            return null;
          }

          if (!transcription.fullText?.trim()) {
            console.log('Empty transcript, skipping AI processing');
            return null;
          }

          try {
            // Pass current title (from calendar event) as fallback for title generation
            const result = await deps.meetingAi.processTranscript(
              transcription.fullText,
              currentMeeting?.title || undefined,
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

        // Step 3.5: Extract decisions from transcript (runs in parallel conceptually)
        await step.run('extract-decisions', async () => {
          if (!deps.decisionExtractor?.isAvailable()) {
            console.log('Decision extractor not available, skipping');
            return;
          }

          if (!transcription.fullText?.trim()) {
            console.log('Empty transcript, skipping decision extraction');
            return;
          }

          try {
            // Fetch transcript segments
            const segments = await deps.drizzle.db
              .select({
                text: transcriptionSegments.text,
                startTime: transcriptionSegments.startTime,
                endTime: transcriptionSegments.endTime,
                speakerLabel: transcriptionSegments.speakerLabel,
              })
              .from(transcriptionSegments)
              .where(
                eq(transcriptionSegments.transcriptionId, transcription.id),
              );

            // Fetch participant mapping for speaker-to-user correlation
            const participants = await deps.drizzle.db
              .select({
                displayName: meetingParticipants.displayName,
                matchedUserId: meetingParticipants.matchedUserId,
              })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

            // Build speaker label mapping (Speaker 1 -> userId)
            const participantMapping = participants
              .filter((p) => p.matchedUserId)
              .map((p, index) => ({
                speakerLabel: `Speaker ${index + 1}`,
                userId: p.matchedUserId!,
                displayName: p.displayName || undefined,
              }));

            const result = await deps.decisionExtractor.extractDecisions(
              meetingId,
              organizationId,
              segments.map((s) => ({
                text: s.text,
                startTime: s.startTime,
                endTime: s.endTime,
                speakerLabel: s.speakerLabel || undefined,
              })),
              participantMapping,
            );

            console.log(
              `Extracted ${result.decisions.length} decisions in ${result.processingTime}ms`,
            );
          } catch (error) {
            console.error('Decision extraction failed:', error);
          }
        });

        // Step 4: Update meeting status to COMPLETED and set AI-generated title
        const meetingInfo = await step.run('update-status', async () => {
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({
              status: 'COMPLETED',
              // Use AI-generated title, fallback to current title
              title:
                aiResult?.title || currentMeeting?.title || 'Untitled Meeting',
            })
            .where(eq(meetings.id, meetingId))
            .returning({
              title: meetings.title,
              createdBy: meetings.createdBy,
            });
          return updated;
        });

        // Step 5: Notify user via WebSocket when transcript is ready
        await step.run('notify-user', async () => {
          if (!deps.websocket || !meetingInfo?.createdBy) {
            console.log(
              'WebSocket not available or no createdBy, skipping notification',
            );
            return;
          }

          deps.websocket.emitMeetingStatusChanged(meetingInfo.createdBy, {
            meetingId,
            title: meetingInfo.title || 'Untitled Meeting',
            previousStatus: 'PROCESSING',
            newStatus: 'COMPLETED',
          });
          console.log(
            `Notified user ${meetingInfo.createdBy} of transcript completion`,
          );
        });

        // Step 6: Generate task suggestions via Task Service
        await step.run('generate-suggestions', async () => {
          const taskServiceUrl = process.env.TASK_SERVICE_URL;
          if (!taskServiceUrl || !transcription.fullText) {
            console.log(
              'Task service URL not configured or no transcript, skipping suggestions',
            );
            return;
          }

          try {
            // Fetch meeting participants
            const participants = await deps.drizzle.db
              .select({
                displayName: meetingParticipants.displayName,
                email: meetingParticipants.email,
                platformUserId: meetingParticipants.matchedUserId,
              })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

            // Fetch transcript segments with timing (limit to 100 most relevant)
            const segments = await deps.drizzle.db
              .select({
                text: transcriptionSegments.text,
                startTime: transcriptionSegments.startTime,
                endTime: transcriptionSegments.endTime,
                speakerLabel: transcriptionSegments.speakerLabel,
              })
              .from(transcriptionSegments)
              .where(
                eq(transcriptionSegments.transcriptionId, transcription.id),
              )
              .limit(100);

            // Get meeting start time
            const [meetingDetails] = await deps.drizzle.db
              .select({
                actualStart: meetings.actualStart,
                scheduledStart: meetings.scheduledStart,
              })
              .from(meetings)
              .where(eq(meetings.id, meetingId));

            const meetingStartTime =
              meetingDetails?.actualStart ||
              meetingDetails?.scheduledStart ||
              new Date();

            // Call suggestions/generate endpoint with enhanced context

            const response = await fetch(
              `${taskServiceUrl}/suggestions/generate`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-internal-service-key':
                    process.env.INTERNAL_SERVICE_KEY || '',
                  'x-user-id': meetingInfo?.createdBy || '',
                  'x-organization-id': organizationId,
                },
                body: JSON.stringify({
                  meetingId,
                  organizationId,
                  userId: meetingInfo?.createdBy,
                  transcriptSummary:
                    aiResult?.summary || transcription.fullText,
                  // Enhanced context for intelligent suggestions
                  participants: participants.map((p) => ({
                    displayName: p.displayName,
                    email: p.email,
                    platformUserId: p.platformUserId,
                  })),
                  transcriptSegments: segments.map((s) => ({
                    text: s.text,
                    startTime: s.startTime,
                    endTime: s.endTime,
                    speakerLabel: s.speakerLabel,
                  })),
                  meetingStartTime: meetingStartTime.toISOString(),
                }),
              },
            );

            if (!response.ok) {
              console.error(
                'Failed to generate suggestions:',
                await response.text(),
              );
            } else {
              const result = await response.json();
              console.log(
                `Generated ${result.generatedCount} suggestions for meeting ${meetingId}`,
              );
            }
          } catch (error) {
            // Log but don't fail the workflow if suggestion generation fails
            console.error('Failed to generate suggestions:', error);
          }
        });

        // Step 7: Publish meeting.completed event to context graph
        await step.run('publish-context-graph', async () => {
          if (!deps.contextGraphPublisher) {
            console.log('Context graph publisher not available, skipping');
            return;
          }

          try {
            // Fetch meeting details for context graph
            const [meeting] = await deps.drizzle.db
              .select({
                id: meetings.id,
                title: meetings.title,
                actualStart: meetings.actualStart,
                actualEnd: meetings.actualEnd,
                scheduledStart: meetings.scheduledStart,
                scheduledEnd: meetings.scheduledEnd,
              })
              .from(meetings)
              .where(eq(meetings.id, meetingId));

            // Fetch participant user IDs
            const participants = await deps.drizzle.db
              .select({ matchedUserId: meetingParticipants.matchedUserId })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

            // Fetch some transcript segments for context (limited)
            const segments = await deps.drizzle.db
              .select({
                id: transcriptionSegments.id,
                text: transcriptionSegments.text,
                startTime: transcriptionSegments.startTime,
                endTime: transcriptionSegments.endTime,
                speakerLabel: transcriptionSegments.speakerLabel,
              })
              .from(transcriptionSegments)
              .where(
                eq(transcriptionSegments.transcriptionId, transcription.id),
              )
              .limit(20);

            await deps.contextGraphPublisher.publishMeetingCompleted({
              meetingId,
              organizationId,
              title: meeting?.title || 'Untitled Meeting',
              summary: aiResult?.summary,
              embedding: aiResult?.embedding,
              startTime: (
                meeting?.actualStart ||
                meeting?.scheduledStart ||
                new Date()
              ).toISOString(),
              endTime: (
                meeting?.actualEnd ||
                meeting?.scheduledEnd ||
                new Date()
              ).toISOString(),
              participantIds: participants
                .map((p) => p.matchedUserId)
                .filter((id): id is string => id !== null),
              transcriptSegments: segments.map((s) => ({
                id: s.id,
                text: s.text,
                startTime: s.startTime,
                endTime: s.endTime,
                speakerLabel: s.speakerLabel || undefined,
              })),
            });

            console.log(
              `Published context graph event for meeting ${meetingId}`,
            );
          } catch (error) {
            // Log but don't fail the workflow
            console.error('Failed to publish context graph event:', error);
          }
        });

        // Step 8: Publish extracted topics to context graph
        await step.run('publish-topics', async () => {
          if (!deps.contextGraphPublisher || !aiResult?.topics?.length) {
            console.log('No topics to publish or publisher not available');
            return;
          }

          try {
            await deps.contextGraphPublisher.publishTopicExtracted({
              topics: aiResult.topics.map((t) => ({
                id: t.id,
                name: t.name,
                description: t.description,
                embedding: t.embedding,
              })),
              meetingId,
              organizationId,
            });

            console.log(
              `Published ${aiResult.topics.length} topics for meeting ${meetingId}`,
            );
          } catch (error) {
            console.error('Failed to publish topics:', error);
          }
        });

        // Step 9: Analyze meeting quality signals
        const qualityResult = await step.run('analyze-quality', async () => {
          if (!deps.qualityAnalyzer || !aiResult) {
            console.log(
              'Quality analyzer not available or no AI result, skipping',
            );
            return null;
          }

          try {
            const [meetingDetails] = await deps.drizzle.db
              .select({
                actualStart: meetings.actualStart,
                actualEnd: meetings.actualEnd,
              })
              .from(meetings)
              .where(eq(meetings.id, meetingId));

            const durationMinutes =
              meetingDetails?.actualStart && meetingDetails?.actualEnd
                ? Math.round(
                    (meetingDetails.actualEnd.getTime() -
                      meetingDetails.actualStart.getTime()) /
                      60000,
                  )
                : 0;

            const result: MeetingQualityResult = deps.qualityAnalyzer.analyze({
              durationMinutes,
              decisionCount: aiResult.topics?.length ?? 0, // Topics as proxy for now
              topicCount: aiResult.topics?.length ?? 0,
              actionItemCount: 0, // Will be enriched when suggestion count is known
              participantCount: 0,
              hasRecurringUnresolved: false,
            });

            // Store quality result on meeting record
            await deps.drizzle.db
              .update(meetings)
              .set({
                qualityScore: result.score,
                qualitySignals: JSON.stringify(result.signals),
              })
              .where(eq(meetings.id, meetingId));

            console.log(
              `Meeting quality: ${result.score} (${result.signals.length} signals)`,
            );
            return result;
          } catch (error) {
            console.error('Quality analysis failed:', error);
            return null;
          }
        });

        // Step 10: Generate post-meeting share content
        await step.run('generate-share-content', async () => {
          if (!deps.shareGenerator || !aiResult?.summary) {
            console.log(
              'Share generator not available or no summary, skipping',
            );
            return;
          }

          try {
            const participants = await deps.drizzle.db
              .select({ displayName: meetingParticipants.displayName })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

            const shareContent = await deps.shareGenerator.generateShareContent(
              {
                meetingId,
                organizationId,
                createdBy: meetingInfo?.createdBy || '',
                title: meetingInfo?.title || 'Untitled Meeting',
                summary: aiResult.summary,
                transcript: transcription.fullText || '',
                participants: participants.map(
                  (p) => p.displayName || 'Unknown',
                ),
              },
            );

            if (shareContent && deps.websocket && meetingInfo?.createdBy) {
              deps.websocket.emitMeetingShareReady(meetingInfo.createdBy, {
                meetingId,
                title: meetingInfo.title || 'Untitled Meeting',
                formattedMessage: shareContent.formattedMessage,
                decisions: shareContent.decisions,
                actionItems: shareContent.actionItems,
                qualityScore: qualityResult?.score ?? null,
                qualitySignals: qualityResult?.signals ?? [],
              });

              console.log(`Share content ready for meeting ${meetingId}`);
            }
          } catch (error) {
            console.error('Share content generation failed:', error);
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
