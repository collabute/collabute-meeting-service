import {
  inngestCheckpointingEnabledFromEnv,
  inngestStreamingEnabledFromEnv,
  meetingProcessingCheckpointingFromEnv,
  meetingProcessingOutboxModeFromEnv,
} from './meeting-processing-config';

describe('meeting processing configuration', () => {
  it('keeps checkpointing and streaming disabled by default', () => {
    expect(inngestCheckpointingEnabledFromEnv({})).toBe(false);
    expect(inngestStreamingEnabledFromEnv({})).toBe(false);
    expect(meetingProcessingCheckpointingFromEnv({})).toBe(false);
  });

  it('enables v4 checkpointing with the rollout-safe settings', () => {
    expect(
      meetingProcessingCheckpointingFromEnv({
        INNGEST_CHECKPOINTING_ENABLED: 'true',
      }),
    ).toEqual({
      maxRuntime: '4m',
      bufferedSteps: 1,
    });
  });

  it('accepts only explicit true for feature flags', () => {
    expect(inngestCheckpointingEnabledFromEnv({ INNGEST_CHECKPOINTING_ENABLED: '1' })).toBe(false);
    expect(inngestStreamingEnabledFromEnv({ INNGEST_STREAMING_ENABLED: 'TRUE' })).toBe(true);
  });

  it('prefers the renamed outbox mode and accepts the deprecated fallback', () => {
    expect(
      meetingProcessingOutboxModeFromEnv({
        MEETING_PROCESSING_OUTBOX_MODE: 'outbox',
        MEETING_PROCESSING_DISPATCH_MODE: 'direct',
      }),
    ).toBe('outbox');
    expect(
      meetingProcessingOutboxModeFromEnv({
        MEETING_PROCESSING_DISPATCH_MODE: 'dual',
      }),
    ).toBe('dual');
  });
});
