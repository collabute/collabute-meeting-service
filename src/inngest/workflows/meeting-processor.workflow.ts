import { createHmac } from 'crypto';
import { inngest } from '../inngest.client';
import {
  meetings,
  meetingParticipants,
  transcriptionSegments,
} from '../../database';
import { and, eq, or } from 'drizzle-orm';
import type { MeetingProcessingResult } from '../inngest.types';
import type { InngestDependencies } from '../inngest.functions';
import { meetingProcessingStarted, slackProactiveTrigger } from '../inngest.events';
import type {
  MeetingProcessingStartedData,
  SlackProactiveTriggerData,
} from '../inngest.events';
import { meetingProcessingCheckpointingFromEnv } from '../meeting-processing-config';
import { MEETING_ANALYTICS_EVENTS, trackMeetingEvent } from '../../analytics/collabute-analytics';
import type { MeetingQualityResult } from '../../meetings/services/quality-analyzer.service';
import type { BriefResult, EnrichmentResult } from '../../ai';
import { buildSpeakerUserMapping } from '../../transcription/speaker-attribution.util';
import { detectBlockerSignal, detectDecisionRequest } from './meeting-signal-detection';
import { buildActionItemNotification } from './action-item-notification';
import {
  assertActiveMeetingProcessingGeneration,
  isSupersededMeetingProcessingError,
  normalizeProcessingGeneration,
  shouldRetrySupersededMeetingProcessing,
  SupersededMeetingProcessingError,
} from '../meeting-processing-generation';
import { resolveMeetingProcessingTranscription } from '../meeting-processing-reindex';
import {
  persistMeetingBriefForGeneration,
  persistMeetingEnrichmentForGeneration,
} from '../meeting-processing-persistence';

const INTERNAL_CONTEXT_TTL_MS = 60_000;

type MeetingProcessingPhase = 'transcript' | 'overview' | 'enrichment' | 'total';

export type MeetingProcessingTimingInput = {
  eventId: string;
  runId: string;
  processingGeneration: number;
  phase: MeetingProcessingPhase;
  eventTimestampMs: number;
  phaseStartedAtMs: number;
  completedAtMs: number;
};

export function buildMeetingProcessingTimingMetadata(
  input: MeetingProcessingTimingInput,
): Record<string, string | number> {
  return {
    eventId: input.eventId,
    runId: input.runId,
    processingGeneration: input.processingGeneration,
    phase: input.phase,
    ...(input.phase === 'transcript'
      ? { queueDelayMs: Math.max(0, input.phaseStartedAtMs - input.eventTimestampMs) }
      : {}),
    phaseDurationMs: Math.max(0, input.completedAtMs - input.phaseStartedAtMs),
    totalDurationMs: Math.max(0, input.completedAtMs - input.eventTimestampMs),
  };
}

export const MEETING_PROCESSING_EXPECTED_STATUS = {
  transcriptReady: 'PROCESSING',
  completed: 'TRANSCRIPT_READY',
  failure: ['PROCESSING', 'TRANSCRIPT_READY'],
} as const;

export function meetingProcessingWorkflowTraceId(
  meetingId: string,
  processingGeneration: number,
): string {
  return `meeting_workflow_${meetingId}_${processingGeneration}`;
}

export function meetingProactiveEventId(
  meetingId: string,
  processingGeneration: number,
  proactiveType: SlackProactiveTriggerData['proactiveType'],
): string {
  return `meeting-proactive:${meetingId}:${processingGeneration}:${proactiveType}`;
}

export function meetingProactiveStepId(
  meetingId: string,
  processingGeneration: number,
  proactiveType: SlackProactiveTriggerData['proactiveType'],
): string {
  return `send-${meetingProactiveEventId(meetingId, processingGeneration, proactiveType)}`;
}

export function createMeetingProactiveEvent(
  data: SlackProactiveTriggerData,
  meetingId: string,
  processingGeneration: number,
) {
  const eventData: SlackProactiveTriggerData = {
    organizationId: data.organizationId,
    userId: data.userId,
    proactiveType: data.proactiveType,
    ...(data.meetingId ? { meetingId: data.meetingId } : {}),
    ...(data.taskId ? { taskId: data.taskId } : {}),
    ...(data.contextId ? { contextId: data.contextId } : {}),
    ...(data.recipientId ? { recipientId: data.recipientId } : {}),
    ...(data.recipientType ? { recipientType: data.recipientType } : {}),
    ...(data.severity ? { severity: data.severity } : {}),
    ...(data.dryRun !== undefined ? { dryRun: data.dryRun } : {}),
  };
  return {
    ...slackProactiveTrigger.create(eventData),
    id: meetingProactiveEventId(meetingId, processingGeneration, data.proactiveType),
  };
}

export function meetingProcessingTotalDurationMs(
  eventTimestampMs: number | null,
  nowMs: number = Date.now(),
): number | null {
  return eventTimestampMs === null ? null : Math.max(0, nowMs - eventTimestampMs);
}

export function boundedMeetingProcessingErrorCode(error: unknown): string {
  const name = error instanceof Error ? error.name : 'UnknownError';
  const code = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 64);
  return code || 'UNKNOWN_ERROR';
}

export function meetingProcessingDataFromFailureEvent(value: unknown): MeetingProcessingStartedData {
  if (!value || typeof value !== 'object' || !('data' in value)) {
    throw new Error('Meeting processing failure event is invalid');
  }
  const data: unknown = value.data;
  if (
    !data ||
    typeof data !== 'object' ||
    !('meetingId' in data) ||
    typeof data.meetingId !== 'string' ||
    !('organizationId' in data) ||
    typeof data.organizationId !== 'string'
  ) {
    throw new Error('Meeting processing failure event data is invalid');
  }
  const processingGeneration =
    'processingGeneration' in data ? data.processingGeneration : undefined;
  const reindexRevisionId = 'reindexRevisionId' in data ? data.reindexRevisionId : undefined;
  if (
    processingGeneration !== undefined &&
    (typeof processingGeneration !== 'number' ||
      !Number.isSafeInteger(processingGeneration) ||
      processingGeneration < 0)
  ) {
    throw new Error('Meeting processing failure generation is invalid');
  }
  if (reindexRevisionId !== undefined && typeof reindexRevisionId !== 'string') {
    throw new Error('Meeting processing failure revision is invalid');
  }
  return {
    meetingId: data.meetingId,
    organizationId: data.organizationId,
    processingGeneration,
    reindexRevisionId,
  };
}

function meetingProcessingFailureEventMetadata(value: unknown): {
  eventId: string;
  eventTimestampMs: number | null;
} {
  if (!value || typeof value !== 'object') {
    return { eventId: 'unknown', eventTimestampMs: null };
  }
  return {
    eventId: 'id' in value && typeof value.id === 'string' ? value.id : 'unknown',
    eventTimestampMs:
      'ts' in value &&
      typeof value.ts === 'number' &&
      Number.isSafeInteger(value.ts) &&
      value.ts >= 0
        ? value.ts
        : null,
  };
}

export async function markMeetingProcessingFailedAfterRetries(
  deps: InngestDependencies,
  input: {
    meetingId: string;
    organizationId: string;
    processingGeneration: number;
  },
): Promise<boolean> {
  return Boolean(await transitionMeetingProcessingFailedAfterRetries(deps, input));
}

export async function transitionMeetingProcessingFailedAfterRetries(
  deps: InngestDependencies,
  input: {
    meetingId: string;
    organizationId: string;
    processingGeneration: number;
  },
): Promise<{
  title: string | null;
  createdBy: string | null;
  previousStatus: 'PROCESSING' | 'TRANSCRIPT_READY';
} | null> {
  return deps.drizzle.db.transaction(async (tx) => {
    const [meeting] = await tx
      .select({
        title: meetings.title,
        createdBy: meetings.createdBy,
        status: meetings.status,
      })
      .from(meetings)
      .where(
        and(
          eq(meetings.id, input.meetingId),
          eq(meetings.organizationId, input.organizationId),
          eq(meetings.activeProcessingGeneration, input.processingGeneration),
          or(
            eq(meetings.status, MEETING_PROCESSING_EXPECTED_STATUS.failure[0]),
            eq(meetings.status, MEETING_PROCESSING_EXPECTED_STATUS.failure[1]),
          ),
        ),
      )
      .limit(1)
      .for('update');
    if (!meeting || (meeting.status !== 'PROCESSING' && meeting.status !== 'TRANSCRIPT_READY')) {
      return null;
    }
    const [updated] = await tx
      .update(meetings)
      .set({ status: 'FAILED' })
      .where(
        and(
          eq(meetings.id, input.meetingId),
          eq(meetings.organizationId, input.organizationId),
          eq(meetings.activeProcessingGeneration, input.processingGeneration),
          eq(meetings.status, meeting.status),
        ),
      )
      .returning({ id: meetings.id });
    return updated
      ? {
          title: meeting.title,
          createdBy: meeting.createdBy,
          previousStatus: meeting.status,
        }
      : null;
  });
}

export function notifyMeetingProcessingFailureTransition(
  deps: Pick<InngestDependencies, 'websocket'>,
  input: { meetingId: string },
  failedMeeting: {
    title: string | null;
    createdBy: string | null;
    previousStatus: 'PROCESSING' | 'TRANSCRIPT_READY';
  } | null,
): void {
  if (!failedMeeting?.createdBy || !deps.websocket) return;
  deps.websocket.emitMeetingStatusChanged(failedMeeting.createdBy, {
    meetingId: input.meetingId,
    title: failedMeeting.title || 'Untitled Meeting',
    previousStatus: failedMeeting.previousStatus,
    newStatus: 'FAILED',
  });
}

function recordMeetingProcessingTiming(
  deps: InngestDependencies,
  logger: { info(message: string, metadata?: Record<string, unknown>): void },
  organizationId: string,
  workflowTraceId: string,
  timing: MeetingProcessingTimingInput,
): void {
  const properties = {
    ...buildMeetingProcessingTimingMetadata(timing),
    workflowTraceId,
  };
  logger.info('meeting_processing_timing', properties);
  trackMeetingEvent(deps.analytics, {
    event: MEETING_ANALYTICS_EVENTS.WORKFLOW_TIMING,
    organizationId,
    traceId: workflowTraceId,
    properties,
  });
}

function meetingProcessingErrorMetadata(input: {
  eventId: string;
  runId: string;
  processingGeneration: number;
  phase: string;
  error: unknown;
}): Record<string, string | number> {
  return {
    eventId: input.eventId,
    runId: input.runId,
    processingGeneration: input.processingGeneration,
    phase: input.phase,
    errorCode: boundedMeetingProcessingErrorCode(input.error),
  };
}

function meetingDashboardUrl(meetingId: string): string {
  const baseUrl = process.env.FRONTEND_URL ?? 'https://collabute.ai';
  return new URL(`/app/meetings/${encodeURIComponent(meetingId)}`, baseUrl).toString();
}

function signInternalContext(payload: Record<string, unknown>, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export function createMeetingProcessorWorkflow(deps: InngestDependencies) {
  return inngest.createFunction(
    {
      id: 'process-meeting',
      triggers: [meetingProcessingStarted],
      concurrency: {
        key: 'event.data.organizationId',
        limit: 5,
      },
      retries: 3,
      checkpointing: meetingProcessingCheckpointingFromEnv(),
      onFailure: async ({ error, event, step, logger }) => {
        const originalEventEnvelope: unknown = event.data.event;
        const originalEvent = meetingProcessingDataFromFailureEvent(originalEventEnvelope);
        const originalEventMetadata =
          meetingProcessingFailureEventMetadata(originalEventEnvelope);
        const processingGeneration = normalizeProcessingGeneration(
          originalEvent.processingGeneration,
        );
        return step.run('mark-failed', async () => {
          const failedMeeting = await transitionMeetingProcessingFailedAfterRetries(deps, {
            meetingId: originalEvent.meetingId,
            organizationId: originalEvent.organizationId,
            processingGeneration,
          });
          if (!failedMeeting) {
            return {
              meetingId: originalEvent.meetingId,
              transcriptionId: null,
              status: 'superseded' as const,
            };
          }
          notifyMeetingProcessingFailureTransition(
            deps,
            { meetingId: originalEvent.meetingId },
            failedMeeting,
          );

          const errorCode = boundedMeetingProcessingErrorCode(error);
          const totalDurationMs = meetingProcessingTotalDurationMs(
            originalEventMetadata.eventTimestampMs,
          );
          logger.error('meeting_processing_failed', {
            eventId: originalEventMetadata.eventId,
            failedRunId: event.data.run_id,
            processingGeneration,
            totalDurationMs,
            errorCode,
          });
          trackMeetingEvent(deps.analytics, {
            event: MEETING_ANALYTICS_EVENTS.WORKFLOW_FAILED,
            organizationId: originalEvent.organizationId,
            traceId: meetingProcessingWorkflowTraceId(
              originalEvent.meetingId,
              processingGeneration,
            ),
            properties: {
              workflowType: 'meeting_processing',
              meetingId: originalEvent.meetingId,
              eventId: originalEventMetadata.eventId,
              processingGeneration,
              totalDurationMs,
              errorCode,
            },
          });
          return {
            meetingId: originalEvent.meetingId,
            transcriptionId: null,
            status: 'failed' as const,
            error: errorCode,
          };
        });
      },
    },
    async ({ event, step, logger, runId }): Promise<MeetingProcessingResult> => {
      const { meetingId, organizationId } = event.data;
      const processingGeneration = normalizeProcessingGeneration(event.data.processingGeneration);
      const processingFence = { meetingId, organizationId, processingGeneration };
      const reindexRevisionId = event.data.reindexRevisionId;
      const transcriptInputStatus = reindexRevisionId ? 'TRANSCRIPT_READY' : 'PROCESSING';
      const workflowTraceId = meetingProcessingWorkflowTraceId(meetingId, processingGeneration);
      const eventTimestampMs =
        typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now();
      let workflowUserId: string | undefined;

      try {
        // ============================================================
        // PHASE 1: Fast path - Get title + summary to user quickly
        // ============================================================

        // Step 1: Save transcript from Redis to database
        const transcription = await step.run('transcribe', async () => {
          const phaseStartedAtMs = Date.now();
          await assertActiveMeetingProcessingGeneration(deps.drizzle, {
            ...processingFence,
            expectedStatus: transcriptInputStatus,
          });
          const result = await resolveMeetingProcessingTranscription(
            deps.drizzle,
            deps.transcription,
            {
              organizationId,
              meetingId,
              processingGeneration,
              reindexRevisionId,
            },
          );
          if (!result) throw new SupersededMeetingProcessingError();
          await assertActiveMeetingProcessingGeneration(deps.drizzle, {
            ...processingFence,
            expectedStatus: transcriptInputStatus,
          });
          const completedAtMs = Date.now();
          recordMeetingProcessingTiming(deps, logger, organizationId, workflowTraceId, {
            eventId: event.id ?? 'unknown',
            runId,
            processingGeneration,
            phase: 'transcript',
            eventTimestampMs,
            phaseStartedAtMs,
            completedAtMs,
          });
          trackMeetingEvent(deps.analytics, {
            event: MEETING_ANALYTICS_EVENTS.WORKFLOW_STARTED,
            organizationId,
            traceId: workflowTraceId,
            properties: {
              workflowType: 'meeting_processing',
              meetingId,
              runId,
              processingGeneration,
              queueDelayMs: Math.max(0, phaseStartedAtMs - eventTimestampMs),
            },
          });
          return result;
        });

        // Step 2: Get current meeting info (calendar event title as fallback)
        const currentMeeting = await step.run('get-meeting-info', async () => {
          const [meeting] = await deps.drizzle.db
            .select({ title: meetings.title, createdBy: meetings.createdBy })
            .from(meetings)
            .where(
              and(
                eq(meetings.id, meetingId),
                eq(meetings.organizationId, organizationId),
                eq(meetings.activeProcessingGeneration, processingGeneration),
              ),
            );
          return meeting;
        });
        if (!currentMeeting) throw new SupersededMeetingProcessingError();
        workflowUserId = currentMeeting.createdBy ?? undefined;

        // Step 3: Mark transcript available as soon as it is safely persisted.
        const transcriptReadyInfo = await step.run('mark-transcript-ready', async () => {
          if (reindexRevisionId) {
            await assertActiveMeetingProcessingGeneration(deps.drizzle, {
              ...processingFence,
              expectedStatus: 'TRANSCRIPT_READY',
            });
            return currentMeeting;
          }
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({
              status: 'TRANSCRIPT_READY',
            })
            .where(
              and(
                eq(meetings.id, meetingId),
                eq(meetings.organizationId, organizationId),
                eq(meetings.activeProcessingGeneration, processingGeneration),
                eq(meetings.status, MEETING_PROCESSING_EXPECTED_STATUS.transcriptReady),
              ),
            )
            .returning({
              title: meetings.title,
              createdBy: meetings.createdBy,
            });
          if (!updated) throw new SupersededMeetingProcessingError();
          return updated;
        });

        await step.run('notify-transcript-ready', async () => {
          if (reindexRevisionId) return;
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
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
            const phaseStartedAtMs = Date.now();
            let phaseCompleted = false;
            try {
              await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
              if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
                console.log('AI service not available, skipping overview stream');
                phaseCompleted = true;
                return null;
              }

              if (!transcription.fullText?.trim()) {
                console.log('Empty transcript, skipping overview stream');
                phaseCompleted = true;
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
                  await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                    ...processingFence,
                    expectedStatus: 'TRANSCRIPT_READY',
                  });
                  const persisted = await persistMeetingBriefForGeneration(deps.drizzle, {
                    ...processingFence,
                    transcriptionId: transcription.id,
                    title: result.title,
                    summary: result.summary,
                    aiModel: result.aiModel,
                    now: new Date(),
                  });
                  if (!persisted) throw new SupersededMeetingProcessingError();

                  phaseCompleted = true;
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
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                });
                deps.websocket.emitMeetingOverviewDelta(userId, {
                  meetingId,
                  sequence,
                  text: chunk,
                });
              }

              const title = await stream.generateTitle(summary);
              const result: BriefResult = {
                title,
                summary,
                aiModel: stream.aiModel,
              };
              await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                ...processingFence,
                expectedStatus: 'TRANSCRIPT_READY',
              });
              const persisted = await persistMeetingBriefForGeneration(deps.drizzle, {
                ...processingFence,
                transcriptionId: transcription.id,
                title,
                summary,
                aiModel: result.aiModel,
                now: new Date(),
              });
              if (!persisted) throw new SupersededMeetingProcessingError();
              await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                ...processingFence,
                expectedStatus: 'TRANSCRIPT_READY',
              });

              deps.websocket.emitMeetingOverviewCompleted(userId, {
                meetingId,
                title,
                brief: summary,
                aiModel: result.aiModel,
              });

              if (deps.inboxClient?.isAvailable() && transcription.wordCount !== 0) {
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                });
                const notification = await deps.inboxClient.createNotification({
                  userId,
                  organizationId,
                  category: 'MEETING_SUMMARY',
                  type: 'TRANSCRIPT_READY',
                  title: `Transcript ready: ${title}`,
                  description: 'Your meeting overview and transcript are ready to view.',
                  sourceType: 'MEETING',
                  sourceId: meetingId,
                  actionUrl: meetingDashboardUrl(meetingId),
                });
                if (notification) {
                  await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                    ...processingFence,
                    expectedStatus: 'TRANSCRIPT_READY',
                  });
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
              phaseCompleted = true;
              return result;
            } catch (error) {
              if (isSupersededMeetingProcessingError(error)) throw error;
              await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                ...processingFence,
                expectedStatus: 'TRANSCRIPT_READY',
              });
              const message = 'Overview generation failed';
              logger.error(
                'meeting_processing_required_phase_failed',
                meetingProcessingErrorMetadata({
                  eventId: event.id ?? 'unknown',
                  runId,
                  processingGeneration,
                  phase: 'overview',
                  error,
                }),
              );
              if (deps.websocket && userId) {
                deps.websocket.emitMeetingOverviewFailed(userId, {
                  meetingId,
                  message,
                });
              }
              throw error;
            }
            } finally {
              if (phaseCompleted) {
                recordMeetingProcessingTiming(
                  deps,
                  logger,
                  organizationId,
                  workflowTraceId,
                  {
                    eventId: event.id ?? 'unknown',
                    runId,
                    processingGeneration,
                    phase: 'overview',
                    eventTimestampMs,
                    phaseStartedAtMs,
                    completedAtMs: Date.now(),
                  },
                );
              }
            }
          },
        );

        // ============================================================
        // PHASE 2: Background enrichment - must complete before COMPLETED status
        // ============================================================

        // Step 5: Background AI enrichment (clean transcript, topics, embedding)
        const enrichmentResult = await step.run(
          'background-enrichment',
          async (): Promise<EnrichmentResult | null> => {
            const phaseStartedAtMs = Date.now();
            let phaseCompleted = false;
            try {
              await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
              if (!deps.meetingAi || !deps.meetingAi.isAvailable()) {
                console.log('AI service not available, skipping background enrichment');
                phaseCompleted = true;
                return null;
              }

              if (!transcription.fullText?.trim()) {
                console.log('Empty transcript, skipping background enrichment');
                phaseCompleted = true;
                return null;
              }

              try {
                const result = await deps.meetingAi.processEnrichment(
                  transcription.fullText,
                  meetingId,
                  currentMeeting?.createdBy || undefined,
                  organizationId,
                );
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                });

                const topicsForSummary = result.topics.map((topic) => ({
                  id: topic.id,
                  name: topic.name,
                  description: topic.description,
                }));

                const persisted = await persistMeetingEnrichmentForGeneration(deps.drizzle, {
                  ...processingFence,
                  transcriptionId: transcription.id,
                  cleanedText: result.cleanedText,
                  topics: topicsForSummary,
                });
                if (!persisted) throw new SupersededMeetingProcessingError();

                console.log(`Background enrichment completed for meeting ${meetingId}`);
                phaseCompleted = true;
                return result;
              } catch (error) {
                if (isSupersededMeetingProcessingError(error)) throw error;
                logger.warn('meeting_processing_optional_phase_failed', {
                  eventId: event.id ?? 'unknown',
                  runId,
                  processingGeneration,
                  phase: 'enrichment',
                  errorCode: boundedMeetingProcessingErrorCode(error),
                });
                phaseCompleted = true;
                return null;
              }
            } finally {
              if (phaseCompleted) {
                recordMeetingProcessingTiming(
                  deps,
                  logger,
                  organizationId,
                  workflowTraceId,
                  {
                    eventId: event.id ?? 'unknown',
                    runId,
                    processingGeneration,
                    phase: 'enrichment',
                    eventTimestampMs,
                    phaseStartedAtMs,
                    completedAtMs: Date.now(),
                  },
                );
              }
            }
          },
        );

        await step.run('detect-smart-actions', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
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
              processingFence,
            });

            if (currentMeeting?.createdBy && deps.inboxClient?.isAvailable()) {
              const notificationPayload = buildActionItemNotification(
                actions,
                currentMeeting?.title,
              );

              if (notificationPayload) {
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                });
                const notification = await deps.inboxClient.createNotification({
                  userId: currentMeeting.createdBy,
                  organizationId,
                  category: 'MEETING_SUMMARY',
                  type: 'ACTION_ITEM_DETECTED',
                  title: notificationPayload.title,
                  sourceType: 'MEETING',
                  sourceId: meetingId,
                  actionUrl: meetingDashboardUrl(meetingId),
                  metadata: notificationPayload.metadata,
                });
                if (notification && deps.websocket) {
                  await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                    ...processingFence,
                    expectedStatus: 'TRANSCRIPT_READY',
                  });
                  deps.websocket.emitInboxNotification(currentMeeting.createdBy, notification);
                }
              }
            }

            return { detected: actions.length };
          } catch (error) {
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'smart_actions',
                error,
              }),
            );
            return { detected: 0 };
          }
        });

        const backgroundMeetingInfo = await step.run('get-background-meeting-info', async () => {
          const [meeting] = await deps.drizzle.db
            .select({ title: meetings.title, createdBy: meetings.createdBy })
            .from(meetings)
            .where(
              and(
                eq(meetings.id, meetingId),
                eq(meetings.organizationId, organizationId),
                eq(meetings.activeProcessingGeneration, processingGeneration),
              ),
            );
          return meeting || transcriptReadyInfo;
        });

        await step.run('rebuild-meeting-search-index', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
          if (!deps.meetingSearch) {
            console.log('Meeting search service not available, skipping search index rebuild');
            return;
          }

          try {
            const rebuilt = await deps.meetingSearch.rebuildMeetingIndex({
              organizationId,
              meetingId,
              processingGeneration,
              transcriptionId: transcription.id,
            });
            if (rebuilt === 'SUPERSEDED') throw new SupersededMeetingProcessingError();
            if (rebuilt === 'INPUT_CHANGED') {
              logger.warn('meeting_search_index_input_changed', {
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
              });
            }
          } catch (error) {
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'search_index',
                error,
              }),
            );
          }
        });

        // Step 8: Extract decisions from transcript
        await step.run('extract-decisions', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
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
              currentMeeting?.createdBy || undefined,
              () =>
                assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                }),
            );

            console.log(
              `Extracted ${result.decisions.length} decisions in ${result.processingTime}ms`,
            );
          } catch (error) {
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'decision_extraction',
                error,
              }),
            );
          }
        });

        // Step 9: Generate task suggestions via Task Service
        await step.run('generate-suggestions', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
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
              .where(
                and(
                  eq(meetings.id, meetingId),
                  eq(meetings.organizationId, organizationId),
                  eq(meetings.activeProcessingGeneration, processingGeneration),
                  eq(meetings.status, 'TRANSCRIPT_READY'),
                ),
              );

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

            await assertActiveMeetingProcessingGeneration(deps.drizzle, {
              ...processingFence,
              expectedStatus: 'TRANSCRIPT_READY',
            });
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
              console.error('Suggestion generation upstream failure', {
                code: 'SUGGESTION_GENERATION_UPSTREAM_ERROR',
                status: response.status,
                requestId: response.headers.get('x-request-id') ?? null,
                route: '/api/suggestions/generate',
              });
            } else {
              const result = await response.json();
              console.log(
                `Generated ${result.generatedCount} suggestions for meeting ${meetingId}`,
              );
            }
          } catch (error) {
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'suggestions',
                error,
              }),
            );
          }
        });

        // Step 10: Publish meeting.completed event to context graph
        await step.run('publish-context-graph', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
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
              .where(
                and(
                  eq(meetings.id, meetingId),
                  eq(meetings.organizationId, organizationId),
                  eq(meetings.activeProcessingGeneration, processingGeneration),
                ),
              );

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

            await assertActiveMeetingProcessingGeneration(deps.drizzle, {
              ...processingFence,
              expectedStatus: 'TRANSCRIPT_READY',
            });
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
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'context_graph',
                error,
              }),
            );
          }
        });

        // Step 11: Publish extracted topics to context graph
        await step.run('publish-topics', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
          if (!deps.contextGraphPublisher || !enrichmentResult?.topics?.length) {
            console.log('No topics to publish or publisher not available');
            return;
          }

          try {
            await assertActiveMeetingProcessingGeneration(deps.drizzle, {
              ...processingFence,
              expectedStatus: 'TRANSCRIPT_READY',
            });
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
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'topics',
                error,
              }),
            );
          }
        });

        // Step 12: Analyze meeting quality signals
        const qualityResult = await step.run('analyze-quality', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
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
              .where(
                and(
                  eq(meetings.id, meetingId),
                  eq(meetings.organizationId, organizationId),
                  eq(meetings.activeProcessingGeneration, processingGeneration),
                ),
              );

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

            const [updatedMeeting] = await deps.drizzle.db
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
              .where(
                and(
                  eq(meetings.id, meetingId),
                  eq(meetings.organizationId, organizationId),
                  eq(meetings.activeProcessingGeneration, processingGeneration),
                  eq(meetings.status, 'TRANSCRIPT_READY'),
                ),
              )
              .returning({ id: meetings.id });
            if (!updatedMeeting) throw new SupersededMeetingProcessingError();

            console.log(`Meeting quality: ${result.score} (${result.signals.length} signals)`);
            return result;
          } catch (error) {
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'quality',
                error,
              }),
            );
            return null;
          }
        });

        // Step 13: Generate post-meeting share content
        const proactiveEvents = await step.run('generate-share-content', async () => {
          const events: SlackProactiveTriggerData[] = [];
          await assertActiveMeetingProcessingGeneration(deps.drizzle, processingFence);
          if (!deps.shareGenerator || !briefResult?.summary) {
            console.log('Share generator not available or no summary, skipping');
            return events;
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
              await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                ...processingFence,
                expectedStatus: 'TRANSCRIPT_READY',
              });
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
                events.push({
                  organizationId,
                  userId,
                  proactiveType: 'post_meeting_auto_draft',
                  meetingId,
                  contextId: meetingId,
                });
              }

              if (
                shouldCreatePostMeetingDraft &&
                Array.isArray(shareContent.decisions) &&
                shareContent.decisions.length > 0
              ) {
                events.push({
                  organizationId,
                  userId,
                  proactiveType: 'decision_broadcast_suggestion',
                  meetingId,
                  contextId: meetingId,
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
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                });
                await deps.contextGraphPublisher?.publishBlockerSignal({
                  id: `blocker_${meetingId}`,
                  organizationId,
                  title: 'Meeting blocker detected',
                  description: 'A blocker was detected during meeting processing.',
                  severity: blockerSignal.severity === 'med' ? 'medium' : blockerSignal.severity,
                  sourceType: 'meeting',
                  sourceId: meetingId,
                  detectedBy: userId,
                });
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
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
                  },
                });
                events.push({
                  organizationId,
                  userId,
                  proactiveType: 'blocker_escalation_alert',
                  meetingId,
                  contextId: meetingId,
                  severity: blockerSignal.severity,
                });
                if (deps.inboxClient?.isAvailable()) {
                  await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                    ...processingFence,
                    expectedStatus: 'TRANSCRIPT_READY',
                  });
                  const notification = await deps.inboxClient.createNotification({
                    userId,
                    organizationId,
                    category: 'BLOCKER_ALERT',
                    type: 'SYNC_COMPLETED',
                    title: 'Blocker detected',
                    description: 'Review the meeting for a newly detected blocker.',
                    sourceType: 'MEETING',
                    sourceId: meetingId,
                    actionUrl: `/meetings/${meetingId}`,
                    metadata: {
                      severity: blockerSignal.severity,
                    },
                  });
                  if (notification) {
                    await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                      ...processingFence,
                      expectedStatus: 'TRANSCRIPT_READY',
                    });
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
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'TRANSCRIPT_READY',
                });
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
            if (isSupersededMeetingProcessingError(error)) throw error;
            logger.warn(
              'meeting_processing_optional_phase_failed',
              meetingProcessingErrorMetadata({
                eventId: event.id ?? 'unknown',
                runId,
                processingGeneration,
                phase: 'share_content',
                error,
              }),
            );
          }
          return events;
        });

        for (const proactiveEvent of proactiveEvents ?? []) {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, {
            ...processingFence,
            expectedStatus: 'TRANSCRIPT_READY',
          });
          await step.sendEvent(
            meetingProactiveStepId(
              meetingId,
              processingGeneration,
              proactiveEvent.proactiveType,
            ),
            createMeetingProactiveEvent(proactiveEvent, meetingId, processingGeneration),
          );
        }

        const finalMeetingInfo = await step.run('update-status-completed', async () => {
          const [updated] = await deps.drizzle.db
            .update(meetings)
            .set({
              status: 'COMPLETED',
            })
            .where(
              and(
                eq(meetings.id, meetingId),
                eq(meetings.organizationId, organizationId),
                eq(meetings.activeProcessingGeneration, processingGeneration),
                eq(meetings.status, MEETING_PROCESSING_EXPECTED_STATUS.completed),
              ),
            )
            .returning({
              title: meetings.title,
              createdBy: meetings.createdBy,
            });
          if (!updated) throw new SupersededMeetingProcessingError();
          return updated;
        });

        await step.run('notify-user-completed', async () => {
          await assertActiveMeetingProcessingGeneration(deps.drizzle, {
            ...processingFence,
            expectedStatus: 'COMPLETED',
          });
          if (finalMeetingInfo?.createdBy) {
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
              await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                ...processingFence,
                expectedStatus: 'COMPLETED',
              });
              const notification = await deps.inboxClient.createNotification({
                userId: finalMeetingInfo.createdBy,
                organizationId,
                category: 'MEETING_SUMMARY',
                type: 'MEETING_COMPLETED',
                title: `Meeting completed: ${finalMeetingInfo.title || 'Untitled Meeting'}`,
                description: 'Your meeting has wrapped up.',
                sourceType: 'MEETING',
                sourceId: meetingId,
                actionUrl: meetingDashboardUrl(meetingId),
              });
              if (notification && deps.websocket) {
                await assertActiveMeetingProcessingGeneration(deps.drizzle, {
                  ...processingFence,
                  expectedStatus: 'COMPLETED',
                });
                deps.websocket.emitInboxNotification(finalMeetingInfo.createdBy, notification);
              }
            }
          }

          await assertActiveMeetingProcessingGeneration(deps.drizzle, {
            ...processingFence,
            expectedStatus: 'COMPLETED',
          });
          const completedAtMs = Date.now();
          recordMeetingProcessingTiming(deps, logger, organizationId, workflowTraceId, {
            eventId: event.id ?? 'unknown',
            runId,
            processingGeneration,
            phase: 'total',
            eventTimestampMs,
            phaseStartedAtMs: eventTimestampMs,
            completedAtMs,
          });
          trackMeetingEvent(deps.analytics, {
            event: MEETING_ANALYTICS_EVENTS.WORKFLOW_COMPLETED,
            distinctId: workflowUserId,
            organizationId,
            traceId: workflowTraceId,
            properties: {
              workflowType: 'meeting_processing',
              meetingId,
              transcriptionId: transcription.id,
              runId,
              processingGeneration,
              totalDurationMs: Math.max(0, completedAtMs - eventTimestampMs),
            },
          });
        });

        return {
          meetingId,
          transcriptionId: transcription.id,
          status: 'completed',
        };
      } catch (error) {
        if (isSupersededMeetingProcessingError(error)) {
          const generationStillActive = await shouldRetrySupersededMeetingProcessing(
            deps.drizzle,
            processingFence,
          );
          if (generationStillActive) {
            throw error;
          }
          return {
            meetingId,
            transcriptionId: null,
            status: 'superseded',
          };
        }
        throw error;
      }
    },
  );
}
