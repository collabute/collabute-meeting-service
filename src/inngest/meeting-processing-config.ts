export type MeetingProcessingOutboxMode = 'direct' | 'dual' | 'outbox';

export type MeetingProcessingConfigEnv = {
  INNGEST_CHECKPOINTING_ENABLED?: string;
  INNGEST_STREAMING_ENABLED?: string;
  MEETING_PROCESSING_OUTBOX_MODE?: string;
  MEETING_PROCESSING_DISPATCH_MODE?: string;
};

function enabledFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true';
}

export function meetingProcessingOutboxModeFromEnv(
  env: MeetingProcessingConfigEnv = process.env,
): MeetingProcessingOutboxMode {
  const value = (
    env.MEETING_PROCESSING_OUTBOX_MODE ?? env.MEETING_PROCESSING_DISPATCH_MODE
  )
    ?.trim()
    .toLowerCase();
  return value === 'dual' || value === 'outbox' ? value : 'direct';
}

/** @deprecated Use meetingProcessingOutboxModeFromEnv. */
export const meetingProcessingDispatchModeFromEnv = meetingProcessingOutboxModeFromEnv;

export function inngestCheckpointingEnabledFromEnv(
  env: MeetingProcessingConfigEnv = process.env,
): boolean {
  return enabledFlag(env.INNGEST_CHECKPOINTING_ENABLED);
}

export function inngestStreamingEnabledFromEnv(
  env: MeetingProcessingConfigEnv = process.env,
): boolean {
  return enabledFlag(env.INNGEST_STREAMING_ENABLED);
}

export function meetingProcessingCheckpointingFromEnv(
  env: MeetingProcessingConfigEnv = process.env,
): false | { maxRuntime: '4m'; bufferedSteps: 1 } {
  return inngestCheckpointingEnabledFromEnv(env)
    ? { maxRuntime: '4m', bufferedSteps: 1 }
    : false;
}
