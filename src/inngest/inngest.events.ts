import { eventType, staticSchema } from 'inngest';

export type MeetingProcessingStartedData = {
  meetingId: string;
  organizationId: string;
  processingGeneration?: number;
  reindexRevisionId?: string;
};

export type MeetingProcessingCompletedData = {
  meetingId: string;
  organizationId: string;
  processingGeneration?: number;
  transcriptionId: string;
};

export type MeetingProcessingFailedData = {
  meetingId: string;
  organizationId: string;
  processingGeneration?: number;
  error: string;
};

export type ScheduleTriggerData = {
  scheduleId: string;
  runId: string;
  organizationId: string;
  userId: string;
  kind: string;
  prompt: string;
  trustMode: string;
  delivery: unknown;
  context: unknown;
  deadlineAt: string | null;
  scheduledFor: string;
};

export const meetingProcessingStarted = eventType('meeting/processing.started', {
  schema: staticSchema<MeetingProcessingStartedData>(),
});

export const meetingProcessingCompleted = eventType('meeting/processing.completed', {
  schema: staticSchema<MeetingProcessingCompletedData>(),
});

export const meetingProcessingFailed = eventType('meeting/processing.failed', {
  schema: staticSchema<MeetingProcessingFailedData>(),
});

export const scheduleTrigger = eventType('schedule.trigger', {
  schema: staticSchema<ScheduleTriggerData>(),
});

/** Starts a background agent job (row already in agent_jobs as queued). */
export type AgentJobRunData = {
  jobId: string;
  userId: string;
  organizationId: string;
  userName: string | null;
  userEmail: string;
  organizationName: string | null;
};

/** The user's answer to a job waiting on their OK. */
export type AgentJobDecisionData = { jobId: string; approved: boolean };

export type AgentJobCancelData = { jobId: string };

export const agentJobRun = eventType('agent-job/run', {
  schema: staticSchema<AgentJobRunData>(),
});

export const agentJobDecision = eventType('agent-job/decision', {
  schema: staticSchema<AgentJobDecisionData>(),
});

export const agentJobCancel = eventType('agent-job/cancel', {
  schema: staticSchema<AgentJobCancelData>(),
});

export const inngestEvents = {
  meetingProcessingStarted,
  meetingProcessingCompleted,
  meetingProcessingFailed,
  scheduleTrigger,
  agentJobRun,
  agentJobDecision,
  agentJobCancel,
} as const;
