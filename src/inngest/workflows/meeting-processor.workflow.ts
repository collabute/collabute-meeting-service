import { createHmac } from 'crypto';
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
import { MEETING_ANALYTICS_EVENTS, trackMeetingEvent } from '../../analytics/collabute-analytics';
import type { MeetingQualityResult } from '../../meetings/services/quality-analyzer.service';
import type { BriefResult, EnrichmentResult } from '../../ai';
import { buildSpeakerUserMapping } from '../../transcription/speaker-attribution.util';
import { detectBlockerSignal, detectDecisionRequest } from './meeting-signal-detection';
import { buildActionItemNotification } from './action-item-notification';

const INTERNAL_CONTEXT_TTL_MS = 60_000;

function signInternalContext(payload: Record<string, unknown>, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

async function saveBriefSummary(
  deps: InngestDependencies,
  transcriptionId: string,
  brief: BriefResult,
): Promise<void> {
  try {
    await deps.drizzle.db.insert(meetingSummaries).values({
      transcriptionId,
      summary: brief.summary,
      cleanedText: '',
      aiModel: brief.aiModel,
      topics: [],
      processedAt: new Date(),
    });
  } catch (error: unknown) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    await deps.drizzle.db
      .update(meetingSummaries)
      .set({
        summary: brief.summary,
        aiModel: brief.aiModel,
        processedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(meetingSummaries.transcriptionId, transcriptionId));
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  const err = error as { code?: string; message?: string };
  return Boolean(
    err?.code === '23505' ||
    err?.message?.includes('duplicate key') ||
    err?.message?.includes('unique constraint'),
  );
}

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
      const workflowTraceId = `meeting_workflow_${meetingId}`;
      let workflowUserId: string | undefined;

      try {
        // ============================================================
        // PHASE 1: Fast path - Get title + summary to user quickly
        // ============================================================

        // Step 1: Save transcript from Redis to database
        const transcription = await step.run('transcribe', async () => {
          const result = await deps.transcription.processMeeting(meetingId, organizationId);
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
        workflowUserId = currentMeeting?.createdBy ?? undefined;

        // Emit lifecycle telemetry from inside a durable step so Inngest
        // memoizes it. Code outside `step.run` re-executes on every workflow
        // re-invocation (once per remaining step, plus retries), which would
        // otherwise inflate this single start into one event per later step.
        await step.run('track-workflow-started', async () => {
          trackMeetingEvent(deps.analytics, {
            event: MEETING_ANALYTICS_EVENTS.WORKFLOW_STARTED,
            distinctId: workflowUserId,
            organizationId,
            traceId: workflowTraceId,
            properties: {
              workflowType: 'meeting_processing',
              meetingId,
            },
          });
          return null;
        });

        // Step 3: Mark transcript available as soon as it is safely persisted.
        const transcriptReadyInfo = await step.run('mark-transcript-ready', async () => {
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({
              status: 'TRANSCRIPT_READY',
            })
            .where(eq(meetings.id, meetingId))
            .returning({
              title: meetings.title,
              createdBy: meetings.createdBy,
            });
          return updated || currentMeeting;
        });

        await step.run('notify-transcript-ready', async () => {
          if (!transcriptReadyInfo?.createdBy || !deps.websocket) {
            return;
          }

          deps.websocket.emitMeetingStatusChanged(transcriptReadyInfo.createdBy, {
            meetingId,
            title: transcriptReadyInfo.title || 'Untitled Meeting',
            previousStatus: 'PROCESSING',
            newStatus: 'TRANSCRIPT_READY',
          });
        });

        // Step 4: Stream the user-facing overview while background work waits.
        const briefResult = await step.run(
          'stream-overview',
          async (): Promise<BriefResult | null> => {
            if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
              console.log('AI service not available, skipping overview stream');
              return null;
            }

            if (!transcription.fullText?.trim()) {
              console.log('Empty transcript, skipping overview stream');
              return null;
            }

            const userId = transcriptReadyInfo?.createdBy || currentMeeting?.createdBy;
            const calendarTitle = currentMeeting?.title || undefined;

            try {
              if (!deps.websocket || !userId) {
                const result = await deps.meetingAi.generateBrief(
                  transcription.fullText,
                  calendarTitle,
                  meetingId,
                  userId || undefined,
                  organizationId,
                );

                await saveBriefSummary(deps, transcription.id, result);

                await deps.drizzle.db
                  .update(meetings)
                  .set({ title: result.title })
                  .where(eq(meetings.id, meetingId));

                return result;
              }

              deps.websocket.emitMeetingOverviewStarted(userId, { meetingId });

              const stream = await deps.meetingAi.streamBrief(
                transcription.fullText,
                calendarTitle,
                meetingId,
                userId,
                organizationId,
              );

              let sequence = 0;
              let summary = '';
              for await (const chunk of stream.textStream) {
                if (!chunk) continue;
                summary += chunk;
                sequence += 1;
                deps.websocket.emitMeetingOverviewDelta(userId, {
                  meetingId,
                  sequence,
                  text: chunk,
                });
              }

              const title = await stream.titlePromise;
              const result: BriefResult = {
                title,
                summary,
                aiModel: stream.aiModel,
              };

              await saveBriefSummary(deps, transcription.id, result);

              await deps.drizzle.db
                .update(meetings)
                .set({ title })
                .where(eq(meetings.id, meetingId));

              deps.websocket.emitMeetingOverviewCompleted(userId, {
                meetingId,
                title,
                brief: summary,
                aiModel: result.aiModel,
              });

              if (deps.inboxClient?.isAvailable() && transcription.wordCount !== 0) {
                const shareToken = await deps.shareLink?.ensureShareTokenForMeeting(meetingId);
                const shareUrl = shareToken ? deps.shareLink!.buildShareUrl(shareToken) : undefined;

                const notification = await deps.inboxClient.createNotification({
                  userId,
                  organizationId,
                  category: 'MEETING_SUMMARY',
                  type: 'TRANSCRIPT_READY',
                  title: `Transcript ready: ${title}`,
                  description: 'Your meeting overview and transcript are ready to view.',
                  sourceType: 'MEETING',
                  sourceId: meetingId,
                  actionUrl: shareUrl,
                });
                if (notification) {
                  deps.websocket.emitInboxNotification(userId, notification);
                  trackMeetingEvent(deps.analytics, {
                    event: MEETING_ANALYTICS_EVENTS.NOTIFICATION_PROCESSING_COMPLETE,
                    distinctId: userId,
                    organizationId,
                    traceId: workflowTraceId,
                    properties: {
                      workflowType: 'meeting_processing',
                      meetingId,
                      notificationId: notification.id,
                    },
                  });
                }
              }

              console.log(`Overview streamed and saved for meeting ${meetingId}`);
              return result;
            } catch (error) {
              const message = 'Overview generation failed';
              const errorName = error instanceof Error ? error.name : 'UnknownError';
              console.error(`Overview stream failed for meeting ${meetingId}: ${errorName}`);
              if (deps.websocket && userId) {
                deps.websocket.emitMeetingOverviewFailed(userId, {
                  meetingId,
                  message,
                });
              }
              return null;
            }
          },
        );

        // Cache the public share link as soon as the summary exists
        // (status is TRANSCRIPT_READY here) so the shareable link is available
        // within ~1 min of the meeting ending, instead of waiting for the
        // background enrichment below to reach COMPLETED. Idempotent: the late
        // ensure-share-token step reuses this token. ensureShareTokenForMeeting
        // no-ops safely if the brief failed and no summary was produced.
        await step.run('ensure-share-token-early', async () => {
          await deps.shareLink?.ensureShareTokenForMeeting(meetingId);
        });

        // ============================================================
        // PHASE 2: Background enrichment - must complete before COMPLETED status
        // ============================================================

        // Step 5: Background AI enrichment (clean transcript, topics, embedding)
        const enrichmentResult = await step.run(
          'background-enrichment',
          async (): Promise<EnrichmentResult | null> => {
            if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
              console.log('AI service not available, skipping background enrichment');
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
              const topicsForSummary = result.topics.map((topic) => ({
                id: topic.id,
                name: topic.name,
                description: topic.description,
              }));

              await deps.drizzle.db
                .update(meetingSummaries)
                .set({
                  cleanedText: result.cleanedText,
                  topics: topicsForSummary,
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

        await step.run('detect-smart-actions', async () => {
          if (!deps.actionDetector?.isAvailable()) {
            return { detected: 0 };
          }
          if (!transcription.fullText?.trim()) {
            return { detected: 0 };
          }
          try {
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
            const actions = await deps.actionDetector.detectActions({
              meetingId,
              transcriptionId: transcription.id,
              organizationId,
              fullText: transcription.fullText,
              segments,
              summary: briefResult?.summary,
              userId: currentMeeting?.createdBy || undefined,
              fromLivePass: false,
            });

            if (currentMeeting?.createdBy && deps.inboxClient?.isAvailable()) {
              const notificationPayload = buildActionItemNotification(
                actions,
                currentMeeting?.title,
              );

              if (notificationPayload) {
                const actionShareToken =
                  await deps.shareLink?.ensureShareTokenForMeeting(meetingId);
                const actionShareUrl = actionShareToken
                  ? deps.shareLink!.buildShareUrl(actionShareToken)
                  : undefined;

                const notification = await deps.inboxClient.createNotification({
                  userId: currentMeeting.createdBy,
                  organizationId,
                  category: 'MEETING_SUMMARY',
                  type: 'ACTION_ITEM_DETECTED',
                  title: notificationPayload.title,
                  sourceType: 'MEETING',
                  sourceId: meetingId,
                  actionUrl: actionShareUrl,
                  metadata: notificationPayload.metadata,
                });
                if (notification && deps.websocket) {
                  deps.websocket.emitInboxNotification(currentMeeting.createdBy, notification);
                }
              }
            }

            return { detected: actions.length };
          } catch (error) {
            console.error(`Smart action detection failed for meeting ${meetingId}:`, error);
            return { detected: 0 };
          }
        });

        const backgroundMeetingInfo = await step.run('get-background-meeting-info', async () => {
          const [meeting] = await deps.drizzle.db
            .select({ title: meetings.title, createdBy: meetings.createdBy })
            .from(meetings)
            .where(eq(meetings.id, meetingId));
          return meeting || transcriptReadyInfo;
        });

        await step.run('rebuild-meeting-search-index', async () => {
          if (!deps.meetingSearch) {
            console.log('Meeting search service not available, skipping search index rebuild');
            return;
          }

          try {
            await deps.meetingSearch.rebuildMeetingIndex(meetingId);
          } catch (error) {
            console.error('Failed to rebuild meeting search index:', error);
          }
        });

        // Step 8: Extract decisions from transcript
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
                id: transcriptionSegments.id,
                text: transcriptionSegments.text,
                startTime: transcriptionSegments.startTime,
                endTime: transcriptionSegments.endTime,
                speakerLabel: transcriptionSegments.speakerLabel,
                speakerId: transcriptionSegments.speakerId,
              })
              .from(transcriptionSegments)
              .where(eq(transcriptionSegments.transcriptionId, transcription.id));
            const participantMapping = buildSpeakerUserMapping(
              segments.map((segment) => ({
                speakerLabel: segment.speakerLabel,
                speakerId: segment.speakerId,
              })),
            );

            const result = await deps.decisionExtractor.extractDecisions(
              meetingId,
              organizationId,
              segments.map((s) => ({
                id: s.id,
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

        // Step 9: Generate task suggestions via Task Service
        await step.run('generate-suggestions', async () => {
          const taskServiceUrl = process.env.TASK_SERVICE_URL;
          const internalServiceKey = process.env.INTERNAL_SERVICE_KEY;
          const userId = backgroundMeetingInfo?.createdBy;
          if (!taskServiceUrl || !transcription.fullText || !internalServiceKey || !userId) {
            console.log('Task suggestion generation prerequisites missing, skipping suggestions');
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
                id: transcriptionSegments.id,
                text: transcriptionSegments.text,
                startTime: transcriptionSegments.startTime,
                endTime: transcriptionSegments.endTime,
                speakerLabel: transcriptionSegments.speakerLabel,
                speakerId: transcriptionSegments.speakerId,
              })
              .from(transcriptionSegments)
              .where(eq(transcriptionSegments.transcriptionId, transcription.id))
              .limit(100);

            const [meetingDetails] = await deps.drizzle.db
              .select({
                actualStart: meetings.actualStart,
                scheduledStart: meetings.scheduledStart,
              })
              .from(meetings)
              .where(eq(meetings.id, meetingId));

            const meetingStartTime =
              meetingDetails?.actualStart || meetingDetails?.scheduledStart || new Date();
            const now = Date.now();
            const internalContext = signInternalContext(
              {
                userId,
                organizationId,
                userRole: 'member',
                iat: now,
                exp: now + INTERNAL_CONTEXT_TTL_MS,
              },
              internalServiceKey,
            );

            const response = await fetch(`${taskServiceUrl}/suggestions/generate`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-collabute-internal-context': internalContext,
              },
              body: JSON.stringify({
                meetingId,
                organizationId,
                userId,
                transcriptSummary: briefResult?.summary || transcription.fullText,
                participants: participants.map((p) => ({
                  displayName: p.displayName,
                  email: p.email,
                  platformUserId: p.platformUserId,
                })),
                transcriptSegments: segments.map((s) => ({
                  id: s.id,
                  text: s.text,
                  startTime: s.startTime,
                  endTime: s.endTime,
                  speakerLabel: s.speakerLabel,
                  speakerId: s.speakerId,
                })),
                meetingStartTime: meetingStartTime.toISOString(),
              }),
            });

            if (!response.ok) {
              console.error('Failed to generate suggestions:', await response.text());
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

        // Step 10: Publish meeting.completed event to context graph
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
                speakerId: transcriptionSegments.speakerId,
              })
              .from(transcriptionSegments)
              .where(eq(transcriptionSegments.transcriptionId, transcription.id))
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
              endTime: (meeting?.actualEnd || meeting?.scheduledEnd || new Date()).toISOString(),
              participantIds: participants
                .map((p) => p.matchedUserId)
                .filter((id): id is string => id !== null),
              transcriptSegments: segments.map((s) => ({
                id: s.id,
                text: s.text,
                startTime: s.startTime,
                endTime: s.endTime,
                speakerLabel: s.speakerLabel || undefined,
                speakerId: s.speakerId || undefined,
              })),
            });

            console.log(`Published context graph event for meeting ${meetingId}`);
          } catch (error) {
            console.error('Failed to publish context graph event:', error);
          }
        });

        // Step 11: Publish extracted topics to context graph
        await step.run('publish-topics', async () => {
          if (!deps.contextGraphPublisher || !enrichmentResult?.topics?.length) {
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

        // Step 12: Analyze meeting quality signals
        const qualityResult = await step.run('analyze-quality', async () => {
          if (!deps.qualityAnalyzer || !briefResult) {
            console.log('Quality analyzer not available or no brief result, skipping');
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
                    (meetingDetails.actualEnd.getTime() - meetingDetails.actualStart.getTime()) /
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
                qualitySignals: result.signals.map((signal) => ({
                  type: signal.type,
                  label: signal.message,
                  score:
                    signal.severity === 'positive' ? 1 : signal.severity === 'neutral' ? 0.5 : 0,
                })),
              })
              .where(eq(meetings.id, meetingId));

            console.log(`Meeting quality: ${result.score} (${result.signals.length} signals)`);
            return result;
          } catch (error) {
            console.error('Quality analysis failed:', error);
            return null;
          }
        });

        // Step 13: Generate post-meeting share content
        await step.run('generate-share-content', async () => {
          if (!deps.shareGenerator || !briefResult?.summary) {
            console.log('Share generator not available or no summary, skipping');
            return;
          }

          try {
            const participants = await deps.drizzle.db
              .select({ displayName: meetingParticipants.displayName })
              .from(meetingParticipants)
              .where(eq(meetingParticipants.meetingId, meetingId));

            const shareContent = await deps.shareGenerator.generateShareContent({
              meetingId,
              organizationId,
              createdBy: backgroundMeetingInfo?.createdBy || '',
              title: backgroundMeetingInfo?.title || 'Untitled Meeting',
              summary: briefResult.summary,
              transcript: transcription.fullText || '',
              participants: participants.map((p) => p.displayName || 'Unknown'),
            });

            if (shareContent && deps.websocket && backgroundMeetingInfo?.createdBy) {
              const userId = backgroundMeetingInfo.createdBy;
              const meetingTitle = backgroundMeetingInfo.title || 'Untitled Meeting';

              deps.websocket.emitMeetingShareReady(userId, {
                meetingId,
                title: meetingTitle,
                formattedMessage: shareContent.formattedMessage,
                decisions: shareContent.decisions,
                actionItems: shareContent.actionItems,
                qualityScore: qualityResult?.score ?? null,
                qualitySignals: qualityResult?.signals ?? [],
              });

              const shouldCreatePostMeetingDraft = qualityResult?.score !== 'needs-attention';
              if (shouldCreatePostMeetingDraft) {
                await inngest.send({
                  name: 'slack/proactive.trigger',
                  data: {
                    organizationId,
                    userId,
                    proactiveType: 'post_meeting_auto_draft',
                    meetingId,
                    contextId: meetingId,
                  },
                });
              }

              if (
                shouldCreatePostMeetingDraft &&
                Array.isArray(shareContent.decisions) &&
                shareContent.decisions.length > 0
              ) {
                await inngest.send({
                  name: 'slack/proactive.trigger',
                  data: {
                    organizationId,
                    userId,
                    proactiveType: 'decision_broadcast_suggestion',
                    meetingId,
                    contextId: meetingId,
                  },
                });
              }

              const blockerSignal = detectBlockerSignal({
                summary: briefResult.summary,
                decisions: Array.isArray(shareContent.decisions) ? shareContent.decisions : [],
                actionItems: Array.isArray(shareContent.actionItems)
                  ? shareContent.actionItems.map((item) =>
                      typeof item === 'string'
                        ? item
                        : item && typeof item === 'object' && 'text' in item
                          ? String((item as { text?: unknown }).text ?? '')
                          : '',
                    )
                  : [],
              });

              if (blockerSignal) {
                await deps.contextGraphPublisher?.publishBlockerSignal({
                  id: `blocker_${meetingId}`,
                  organizationId,
                  title: 'Meeting blocker detected',
                  description: blockerSignal.evidenceSnippet,
                  severity: blockerSignal.severity === 'med' ? 'medium' : blockerSignal.severity,
                  sourceType: 'meeting',
                  sourceId: meetingId,
                  detectedBy: userId,
                  evidenceSnippet: blockerSignal.evidenceSnippet,
                });
                trackMeetingEvent(deps.analytics, {
                  event: MEETING_ANALYTICS_EVENTS.PATTERN_DETECTED_BLOCKER,
                  distinctId: userId,
                  organizationId,
                  traceId: workflowTraceId,
                  properties: {
                    workflowType: 'meeting_processing',
                    meetingId,
                    severity: blockerSignal.severity,
                    evidenceSnippet: blockerSignal.evidenceSnippet,
                  },
                });
                await inngest.send({
                  name: 'slack/proactive.trigger',
                  data: {
                    organizationId,
                    userId,
                    proactiveType: 'blocker_escalation_alert',
                    meetingId,
                    contextId: meetingId,
                    severity: blockerSignal.severity,
                    evidenceSnippet: blockerSignal.evidenceSnippet,
                  },
                });
                if (deps.inboxClient?.isAvailable()) {
                  const notification = await deps.inboxClient.createNotification({
                    userId,
                    organizationId,
                    category: 'BLOCKER_ALERT',
                    type: 'SYNC_COMPLETED',
                    title: 'Blocker detected',
                    description: blockerSignal.evidenceSnippet,
                    sourceType: 'MEETING',
                    sourceId: meetingId,
                    actionUrl: `/meetings/${meetingId}`,
                    metadata: {
                      severity: blockerSignal.severity,
                      evidenceSnippet: blockerSignal.evidenceSnippet,
                    },
                  });
                  if (notification) {
                    deps.websocket.emitInboxNotification(userId, notification);
                  }
                }
              }

              const decisionRequest = detectDecisionRequest({
                summary: briefResult.summary,
                decisions: Array.isArray(shareContent.decisions) ? shareContent.decisions : [],
                actionItems: Array.isArray(shareContent.actionItems)
                  ? shareContent.actionItems.map((item) =>
                      typeof item === 'string'
                        ? item
                        : item && typeof item === 'object' && 'text' in item
                          ? String((item as { text?: unknown }).text ?? '')
                          : '',
                    )
                  : [],
              });

              if (decisionRequest) {
                await deps.contextGraphPublisher?.publishDecisionRequest({
                  id: `decision_request_${meetingId}`,
                  organizationId,
                  title: decisionRequest.title,
                  question: decisionRequest.question,
                  sourceMeetingId: meetingId,
                  requestedByUserId: userId,
                });
              }

              console.log(`Share content ready for meeting ${meetingId}`);
            }
          } catch (error) {
            console.error('Share content generation failed:', error);
          }
        });

        const finalMeetingInfo = await step.run('update-status-completed', async () => {
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({
              status: 'COMPLETED',
            })
            .where(eq(meetings.id, meetingId))
            .returning({
              title: meetings.title,
              createdBy: meetings.createdBy,
            });
          return updated || backgroundMeetingInfo;
        });

        // Safety net: ensure the cached public share link exists by COMPLETED.
        // Normally created earlier (ensure-share-token-early); this idempotently
        // reuses the existing token, or creates it if the early attempt no-oped
        // (e.g. the brief lagged). Self-contained (never throws), so it can't
        // fail the workflow.
        const completionShareToken = await step.run('ensure-share-token', async () => {
          return (await deps.shareLink?.ensureShareTokenForMeeting(meetingId)) ?? null;
        });

        await step.run('notify-user-completed', async () => {
          if (!finalMeetingInfo?.createdBy) {
            return;
          }

          if (deps.websocket) {
            deps.websocket.emitMeetingStatusChanged(finalMeetingInfo.createdBy, {
              meetingId,
              title: finalMeetingInfo.title || 'Untitled Meeting',
              previousStatus: 'TRANSCRIPT_READY',
              newStatus: 'COMPLETED',
            });
            console.log(`Notified user ${finalMeetingInfo.createdBy} of final meeting completion`);
          }

          if (deps.inboxClient?.isAvailable()) {
            const shareUrl = completionShareToken
              ? deps.shareLink!.buildShareUrl(completionShareToken)
              : undefined;
            const notification = await deps.inboxClient.createNotification({
              userId: finalMeetingInfo.createdBy,
              organizationId,
              category: 'MEETING_SUMMARY',
              type: 'MEETING_COMPLETED',
              title: `Meeting completed: ${finalMeetingInfo.title || 'Untitled Meeting'}`,
              description: 'Your meeting has wrapped up.',
              sourceType: 'MEETING',
              sourceId: meetingId,
              actionUrl: shareUrl,
            });
            if (notification && deps.websocket) {
              deps.websocket.emitInboxNotification(finalMeetingInfo.createdBy, notification);
            }
          }
        });

        await step.run('track-workflow-completed', async () => {
          trackMeetingEvent(deps.analytics, {
            event: MEETING_ANALYTICS_EVENTS.WORKFLOW_COMPLETED,
            distinctId: workflowUserId,
            organizationId,
            traceId: workflowTraceId,
            properties: {
              workflowType: 'meeting_processing',
              meetingId,
              transcriptionId: transcription.id,
            },
          });
          return null;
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

        await step.run('track-workflow-failed', async () => {
          trackMeetingEvent(deps.analytics, {
            event: MEETING_ANALYTICS_EVENTS.WORKFLOW_FAILED,
            distinctId: workflowUserId,
            organizationId,
            traceId: workflowTraceId,
            properties: {
              workflowType: 'meeting_processing',
              meetingId,
              error: error instanceof Error ? error.message : 'Unknown error',
            },
          });
          return null;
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
