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
import type { BriefResult, EnrichmentResult } from '../../ai';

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
        // ============================================================
        // PHASE 1: Fast path - Get title + summary to user quickly
        // ============================================================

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

        // Step 3: Generate brief (title + summary only) - FAST
        const briefResult = await step.run(
          'generate-brief',
          async (): Promise<BriefResult | null> => {
            if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
              console.log('AI service not available, skipping brief generation');
              return null;
            }

            if (!transcription.fullText?.trim()) {
              console.log('Empty transcript, skipping brief generation');
              return null;
            }

            try {
              const result = await deps.meetingAi.generateBrief(
                transcription.fullText,
                currentMeeting?.title || undefined,
                meetingId,
                currentMeeting?.createdBy || undefined,
                organizationId,
              );

              // Insert initial summary record (without enrichment data)
              await deps.drizzle.db.insert(meetingSummaries).values({
                transcriptionId: transcription.id,
                summary: result.summary,
                cleanedText: '', // Will be populated by background enrichment
                embedding: null, // Will be populated by background enrichment
                aiModel: result.aiModel,
                embeddingModel: null,
                processedAt: new Date(),
              });

              console.log(`Brief generated for meeting ${meetingId}`);
              return result;
            } catch (error) {
              console.error('Brief generation failed:', error);
              return null;
            }
          },
        );

        // Step 4: Update meeting status to COMPLETED and set AI-generated title
        const meetingInfo = await step.run('update-status', async () => {
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({
              status: 'COMPLETED',
              title:
                briefResult?.title || currentMeeting?.title || 'Untitled Meeting',
            })
            .where(eq(meetings.id, meetingId))
            .returning({
              title: meetings.title,
              createdBy: meetings.createdBy,
            });
          return updated;
        });

        // Step 5: Notify user via WebSocket - user can now see summary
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
            `Notified user ${meetingInfo.createdBy} of meeting completion`,
          );
        });

        // ============================================================
        // PHASE 2: Background enrichment - non-blocking
        // ============================================================

        // Step 6: Background AI enrichment (clean transcript, topics, embedding)
        const enrichmentResult = await step.run(
          'background-enrichment',
          async (): Promise<EnrichmentResult | null> => {
            if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
              console.log(
                'AI service not available, skipping background enrichment',
              );
              return null;
            }

            if (!transcription.fullText?.trim()) {
              console.log('Empty transcript, skipping background enrichment');
              return null;
            }

            try {
              const result = await deps.meetingAi.processEnrichment(
                transcription.fullText,
                meetingId,
                currentMeeting?.createdBy || undefined,
                organizationId,
              );

              // Update the summary record with enrichment data
              await deps.drizzle.db
                .update(meetingSummaries)
                .set({
                  cleanedText: result.cleanedText,
                  embedding:
                    result.embedding.length > 0 ? result.embedding : null,
                  embeddingModel:
                    result.embedding.length > 0 ? result.embeddingModel : null,
                })
                .where(eq(meetingSummaries.transcriptionId, transcription.id));

              console.log(`Background enrichment completed for meeting ${meetingId}`);
              return result;
            } catch (error) {
              console.error('Background enrichment failed:', error);
              return null;
            }
          },
        );

        // Step 7: Extract decisions from transcript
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

            const participants = await deps.drizzle.db
              .select({
                displayName: meetingParticipants.displayName,
                matchedUserId: meetingParticipants.matchedUserId,
              })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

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

        // Step 8: Generate task suggestions via Task Service
        await step.run('generate-suggestions', async () => {
          const taskServiceUrl = process.env.TASK_SERVICE_URL;
          if (!taskServiceUrl || !transcription.fullText) {
            console.log(
              'Task service URL not configured or no transcript, skipping suggestions',
            );
            return;
          }

          try {
            const participants = await deps.drizzle.db
              .select({
                displayName: meetingParticipants.displayName,
                email: meetingParticipants.email,
                platformUserId: meetingParticipants.matchedUserId,
              })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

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
                    briefResult?.summary || transcription.fullText,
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
            console.error('Failed to generate suggestions:', error);
          }
        });

        // Step 9: Publish meeting.completed event to context graph
        await step.run('publish-context-graph', async () => {
          if (!deps.contextGraphPublisher) {
            console.log('Context graph publisher not available, skipping');
            return;
          }

          try {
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

            const participants = await deps.drizzle.db
              .select({ matchedUserId: meetingParticipants.matchedUserId })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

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
              summary: briefResult?.summary,
              embedding: enrichmentResult?.embedding,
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
            console.error('Failed to publish context graph event:', error);
          }
        });

        // Step 10: Publish extracted topics to context graph
        await step.run('publish-topics', async () => {
          if (
            !deps.contextGraphPublisher ||
            !enrichmentResult?.topics?.length
          ) {
            console.log('No topics to publish or publisher not available');
            return;
          }

          try {
            await deps.contextGraphPublisher.publishTopicExtracted({
              topics: enrichmentResult.topics.map((t) => ({
                id: t.id,
                name: t.name,
                description: t.description,
                embedding: t.embedding,
              })),
              meetingId,
              organizationId,
            });

            console.log(
              `Published ${enrichmentResult.topics.length} topics for meeting ${meetingId}`,
            );
          } catch (error) {
            console.error('Failed to publish topics:', error);
          }
        });

        // Step 11: Analyze meeting quality signals
        const qualityResult = await step.run('analyze-quality', async () => {
          if (!deps.qualityAnalyzer || !briefResult) {
            console.log(
              'Quality analyzer not available or no brief result, skipping',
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
              decisionCount: enrichmentResult?.topics?.length ?? 0,
              topicCount: enrichmentResult?.topics?.length ?? 0,
              actionItemCount: 0,
              participantCount: 0,
              hasRecurringUnresolved: false,
            });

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

        // Step 12: Generate post-meeting share content
        await step.run('generate-share-content', async () => {
          if (!deps.shareGenerator || !briefResult?.summary) {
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
                summary: briefResult.summary,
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
