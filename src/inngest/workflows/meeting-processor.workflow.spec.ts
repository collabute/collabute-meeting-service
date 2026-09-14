jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

import { InngestTestEngine } from '@inngest/test';
import type { InngestDependencies } from '../inngest.functions';
import { SupersededMeetingProcessingError } from '../meeting-processing-generation';
import {
  boundedMeetingProcessingErrorCode,
  buildMeetingProcessingTimingMetadata,
  createMeetingProactiveEvent,
  createMeetingProcessorWorkflow,
  MEETING_PROCESSING_EXPECTED_STATUS,
  markMeetingProcessingFailedAfterRetries,
  meetingProcessingDataFromFailureEvent,
  meetingProcessingTotalDurationMs,
  meetingProcessingWorkflowTraceId,
  meetingProactiveEventId,
  meetingProactiveStepId,
  notifyMeetingProcessingFailureTransition,
} from './meeting-processor.workflow';

type MeetingProcessorStepMock = {
  id: string;
  handler: () => unknown;
};

function drizzleWithActiveGeneration(active: boolean): InngestDependencies['drizzle'] {
  const rows = active ? [{ id: 'meeting-1' }] : [];
  return {
    db: {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() =>
            Object.assign(Promise.resolve(rows), {
              limit: jest.fn().mockResolvedValue(rows),
            }),
          ),
        })),
      })),
    },
  } as never;
}

function createMinimalWorkflowDependencies(
  drizzle: InngestDependencies['drizzle'] = {} as InngestDependencies['drizzle'],
): Pick<InngestDependencies, 'drizzle' | 'transcription'> {
  return {
    drizzle,
    transcription: {} as InngestDependencies['transcription'],
  };
}

function createCompletionStepMocks(): MeetingProcessorStepMock[] {
  const meeting = { title: 'Canonical Meeting', createdBy: 'user-1' };

  return [
    {
      id: 'transcribe',
      handler: () => ({
        id: 'transcription-1',
        fullText: 'A canonical transcript',
        wordCount: 3,
      }),
    },
    { id: 'get-meeting-info', handler: () => meeting },
    { id: 'mark-transcript-ready', handler: () => meeting },
    { id: 'notify-transcript-ready', handler: () => undefined },
    { id: 'stream-overview', handler: () => null },
    { id: 'background-enrichment', handler: () => null },
    { id: 'detect-smart-actions', handler: () => ({ detected: 0 }) },
    { id: 'get-background-meeting-info', handler: () => meeting },
    { id: 'rebuild-meeting-search-index', handler: () => undefined },
    { id: 'extract-decisions', handler: () => undefined },
    { id: 'generate-suggestions', handler: () => undefined },
    { id: 'publish-context-graph', handler: () => undefined },
    { id: 'publish-topics', handler: () => undefined },
    { id: 'analyze-quality', handler: () => null },
    { id: 'generate-share-content', handler: () => [] },
    { id: 'update-status-completed', handler: () => meeting },
    { id: 'notify-user-completed', handler: () => undefined },
  ];
}

describe('meeting-processor workflow', () => {
  it('completes the canonical reindex path through the supported test engine', async () => {
    const workflow = createMeetingProcessorWorkflow(createMinimalWorkflowDependencies());
    const engine = new InngestTestEngine({ function: workflow });

    const { result, ctx } = await engine.execute({
      events: [
        {
          name: 'meeting/processing.started',
          data: {
            meetingId: 'meeting-1',
            organizationId: 'organization-1',
            processingGeneration: 4,
            reindexRevisionId: 'revision-2',
          },
        },
      ],
      steps: createCompletionStepMocks(),
    });

    expect(result).toEqual({
      meetingId: 'meeting-1',
      transcriptionId: 'transcription-1',
      status: 'completed',
    });
    expect(ctx.step.run).toHaveBeenCalledWith('update-status-completed', expect.any(Function));
    expect(ctx.step.run).toHaveBeenCalledWith('notify-user-completed', expect.any(Function));
  });

  it('returns superseded when a workflow step detects a stale generation', async () => {
    const workflow = createMeetingProcessorWorkflow(
      createMinimalWorkflowDependencies(drizzleWithActiveGeneration(false)),
    );
    const engine = new InngestTestEngine({ function: workflow });

    const { result } = await engine.execute({
      events: [
        {
          name: 'meeting/processing.started',
          data: {
            meetingId: 'meeting-1',
            organizationId: 'organization-1',
            processingGeneration: 5,
          },
        },
      ],
      steps: [
        {
          id: 'transcribe',
          handler: () => {
            throw new SupersededMeetingProcessingError();
          },
        },
      ],
    });

    expect(result).toEqual({
      meetingId: 'meeting-1',
      transcriptionId: null,
      status: 'superseded',
    });
  });

  it('fences terminal failure updates by organization and generation', async () => {
    const returning = jest.fn().mockResolvedValue([{ id: 'meeting-1' }]);
    const where = jest.fn(() => ({ returning }));
    const set = jest.fn(() => ({ where }));
    const update = jest.fn(() => ({ set }));
    const forUpdate = jest.fn().mockResolvedValue([
      { title: 'Meeting', createdBy: 'user-1', status: 'PROCESSING' },
    ]);
    const tx = {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest.fn(() => ({ for: forUpdate })),
          })),
        })),
      })),
      update,
    };
    const transaction = jest.fn(async (operation: (value: typeof tx) => Promise<unknown>) =>
      operation(tx),
    );

    await expect(
      markMeetingProcessingFailedAfterRetries(
        { drizzle: { db: { transaction } } } as never,
        {
          meetingId: 'meeting-1',
          organizationId: 'organization-1',
          processingGeneration: 4,
        },
      ),
    ).resolves.toBe(true);

    expect(set).toHaveBeenCalledWith({ status: 'FAILED' });
  });

  it('returns false when a superseded generation cannot be marked failed', async () => {
    const update = jest.fn();
    const tx = {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue([]) })),
          })),
        })),
      })),
      update,
    };
    const transaction = jest.fn(async (operation: (value: typeof tx) => Promise<unknown>) =>
      operation(tx),
    );

    await expect(
      markMeetingProcessingFailedAfterRetries(
        { drizzle: { db: { transaction } } } as never,
        {
          meetingId: 'meeting-1',
          organizationId: 'organization-1',
          processingGeneration: 3,
        },
      ),
    ).resolves.toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('notifies status only for a successful fenced failure transition', () => {
    const websocket = { emitMeetingStatusChanged: jest.fn() };

    notifyMeetingProcessingFailureTransition(
      { websocket } as never,
      { meetingId: 'meeting-1' },
      null,
    );
    expect(websocket.emitMeetingStatusChanged).not.toHaveBeenCalled();

    notifyMeetingProcessingFailureTransition(
      { websocket } as never,
      { meetingId: 'meeting-1' },
      {
        title: 'Meeting',
        createdBy: 'user-1',
        previousStatus: 'TRANSCRIPT_READY',
      },
    );
    expect(websocket.emitMeetingStatusChanged).toHaveBeenCalledWith('user-1', {
      meetingId: 'meeting-1',
      title: 'Meeting',
      previousStatus: 'TRANSCRIPT_READY',
      newStatus: 'FAILED',
    });
  });

  it('reads the original typed payload from the v4 failure event envelope', () => {
    expect(
      meetingProcessingDataFromFailureEvent({
        name: 'meeting/processing.started',
        data: {
          meetingId: 'meeting-1',
          organizationId: 'organization-1',
          processingGeneration: 3,
        },
      }),
    ).toEqual({
      meetingId: 'meeting-1',
      organizationId: 'organization-1',
      processingGeneration: 3,
      reindexRevisionId: undefined,
    });
  });

  it('builds event-based timing metadata without payload content', () => {
    expect(
      buildMeetingProcessingTimingMetadata({
        eventId: 'event-1',
        runId: 'run-1',
        processingGeneration: 5,
        phase: 'overview',
        eventTimestampMs: 1_000,
        phaseStartedAtMs: 2_000,
        completedAtMs: 2_600,
      }),
    ).toEqual({
      eventId: 'event-1',
      runId: 'run-1',
      processingGeneration: 5,
      phase: 'overview',
      phaseDurationMs: 600,
      totalDurationMs: 1_600,
    });
    expect(
      buildMeetingProcessingTimingMetadata({
        eventId: 'event-1',
        runId: 'run-1',
        processingGeneration: 5,
        phase: 'transcript',
        eventTimestampMs: 1_000,
        phaseStartedAtMs: 1_400,
        completedAtMs: 1_900,
      }),
    ).toMatchObject({
      queueDelayMs: 400,
      phaseDurationMs: 500,
    });
  });

  it('bounds error codes without exposing error messages', () => {
    const error = new Error('transcript and model output must stay private');
    error.name = 'Upstream Provider/Timeout';

    expect(boundedMeetingProcessingErrorCode(error)).toBe('UPSTREAM_PROVIDER_TIMEOUT');
    expect(boundedMeetingProcessingErrorCode(error)).not.toContain('TRANSCRIPT');
  });

  it('uses generation-scoped traces and explicit state-machine fences', () => {
    expect(meetingProcessingWorkflowTraceId('meeting-1', 4)).toBe(
      'meeting_workflow_meeting-1_4',
    );
    expect(MEETING_PROCESSING_EXPECTED_STATUS).toEqual({
      transcriptReady: 'PROCESSING',
      completed: 'TRANSCRIPT_READY',
      failure: ['PROCESSING', 'TRANSCRIPT_READY'],
    });
  });

  it('derives failure duration only from the original event timestamp', () => {
    expect(meetingProcessingTotalDurationMs(1_000, 2_500)).toBe(1_500);
    expect(meetingProcessingTotalDurationMs(null, 2_500)).toBeNull();
  });

  it('builds deterministic proactive event and step IDs', () => {
    expect(meetingProactiveEventId('meeting-1', 4, 'post_meeting_auto_draft')).toBe(
      'meeting-proactive:meeting-1:4:post_meeting_auto_draft',
    );
    expect(meetingProactiveStepId('meeting-1', 4, 'post_meeting_auto_draft')).toBe(
      'send-meeting-proactive:meeting-1:4:post_meeting_auto_draft',
    );
    const inputWithPrivateText = {
      organizationId: 'organization-1',
      userId: 'user-1',
      proactiveType: 'post_meeting_auto_draft' as const,
      meetingId: 'meeting-1',
      evidenceSnippet: 'private transcript-derived text',
    };
    const event = createMeetingProactiveEvent(inputWithPrivateText, 'meeting-1', 4);
    expect(event).toMatchObject({
      id: 'meeting-proactive:meeting-1:4:post_meeting_auto_draft',
      name: 'slack/proactive.trigger',
      data: {
        proactiveType: 'post_meeting_auto_draft',
      },
    });
    expect(event.data).not.toHaveProperty('evidenceSnippet');
  });
});
