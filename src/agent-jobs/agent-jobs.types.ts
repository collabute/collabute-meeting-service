import type { AgentJobRecord, AgentJobStatus } from '../database/schema/agent-jobs';

/** What the desktop sees of a job: list, `agent-job:updated` pushes, the notch tray. */
export interface AgentJobDto {
  id: string;
  title: string;
  status: AgentJobStatus;
  /** One short line: the current step, the question, or the result. */
  detail: string | null;
  progress: number | null;
  /** The job's own chat session; opened as its receipt. */
  conversationId: string;
  spokenSummary: string | null;
  /** Set while the job waits on the user. The pending id stays server side. */
  approval: { kind: string; question: string } | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export const ACTIVE_JOB_STATUSES: readonly AgentJobStatus[] = ['queued', 'running', 'needs_you'];

export function isActiveJob(status: AgentJobStatus): boolean {
  return ACTIVE_JOB_STATUSES.includes(status);
}

export function toAgentJobDto(record: AgentJobRecord): AgentJobDto {
  return {
    id: record.id,
    title: record.title,
    status: record.status,
    detail: record.detail ?? null,
    progress: record.progress ?? null,
    conversationId: record.conversationId,
    spokenSummary: record.spokenSummary ?? null,
    approval: record.approval
      ? { kind: record.approval.kind, question: record.approval.question }
      : null,
    error: record.error ?? null,
    createdAt: record.createdAt.toISOString(),
    startedAt: record.startedAt?.toISOString() ?? null,
    finishedAt: record.finishedAt?.toISOString() ?? null,
  };
}

/** The chat session id for a job. Its transcript is the job's receipt. */
export function jobConversationId(jobId: string): string {
  return `job_${jobId}`;
}

/** The job's first message to the agent, wrapping what it was asked to do. */
export function buildJobPrompt(instructions: string): string {
  return [
    "[Background job] You're doing this on your own while the user gets on with other things; they aren't watching this chat.",
    'Do the whole task with your tools, without asking questions. If something is ambiguous, make a sensible choice and say what you chose.',
    'If a step needs their OK (sending, posting, booking, creating, deleting), prepare it and stop: they will approve it, then you carry on.',
    'Finish with a short summary of what you did and where to find it, plain text, a few sentences at most.',
    "The user is told automatically when you finish, in the app and by voice. Don't message them about it on Slack, Teams, email or anywhere else unless the task itself is to send a message.",
    '',
    'The task:',
    instructions.trim(),
  ].join('\n');
}

/** The message that resumes a job after the user answered its approval. */
export function buildResumePrompt(approved: boolean, outcome: string): string {
  return approved
    ? `The user approved it and it's done (${outcome}). Carry on with anything left of the task. If nothing is left, say in one or two sentences what you did.`
    : "The user said no to that step, so it wasn't done. Carry on with anything else that doesn't depend on it. If nothing is left, say in one sentence what you did and didn't do.";
}

/** A few words on what the confirmed action did, for the agent's next round. */
export function summarizeConfirmation(response: Record<string, unknown>): string {
  const message =
    (typeof response.message === 'string' && response.message) ||
    (typeof response.summary === 'string' && response.summary) ||
    (response.success === false &&
      typeof response.error === 'string' &&
      `failed: ${response.error}`) ||
    (response.success === false ? 'it failed' : 'done');
  return message.slice(0, 500);
}
