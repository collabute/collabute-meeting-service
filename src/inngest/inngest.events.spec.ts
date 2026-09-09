import {
  meetingProcessingCompleted,
  meetingProcessingFailed,
  meetingProcessingStarted,
  scheduleTrigger,
  slackProactiveTrigger,
  suggestionReady,
} from './inngest.events';

describe('Inngest v4 events', () => {
  it('registers all current wire names through typed creators', () => {
    expect(
      meetingProcessingStarted.create({
        meetingId: 'meeting-1',
        organizationId: 'organization-1',
        processingGeneration: 3,
        reindexRevisionId: 'revision-1',
      }),
    ).toMatchObject({ name: 'meeting/processing.started' });
    expect(
      meetingProcessingCompleted.create({
        meetingId: 'meeting-1',
        organizationId: 'organization-1',
        processingGeneration: 3,
        transcriptionId: 'transcription-1',
      }),
    ).toMatchObject({ name: 'meeting/processing.completed' });
    expect(
      meetingProcessingFailed.create({
        meetingId: 'meeting-1',
        organizationId: 'organization-1',
        processingGeneration: 3,
        error: 'BOUNDED_ERROR',
      }),
    ).toMatchObject({ name: 'meeting/processing.failed' });
    expect(
      suggestionReady.create({
        userId: 'user-1',
        organizationId: 'organization-1',
        suggestion: {
          id: 'suggestion-1',
          contextType: 'meeting',
          contextId: 'meeting-1',
          preview: 'Preview',
        },
      }),
    ).toMatchObject({ name: 'notification/suggestion.ready' });
    expect(
      slackProactiveTrigger.create({
        userId: 'user-1',
        organizationId: 'organization-1',
        proactiveType: 'post_meeting_auto_draft',
      }),
    ).toMatchObject({ name: 'slack/proactive.trigger' });
    expect(
      scheduleTrigger.create({
        scheduleId: 'schedule-1',
        runId: 'run-1',
        organizationId: 'organization-1',
        userId: 'user-1',
        kind: 'brief',
        prompt: 'Prompt',
        trustMode: 'review',
        delivery: {},
        context: {},
        deadlineAt: null,
        scheduledFor: '2026-09-09T12:00:00.000Z',
      }),
    ).toMatchObject({ name: 'schedule.trigger' });
  });
});
