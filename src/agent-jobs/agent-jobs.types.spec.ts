import {
  buildJobPrompt,
  buildResumePrompt,
  isActiveJob,
  jobConversationId,
  summarizeConfirmation,
  toAgentJobDto,
} from './agent-jobs.types';
import type { AgentJobRecord } from '../database/schema/agent-jobs';

const record = (over: Partial<AgentJobRecord> = {}): AgentJobRecord => ({
  id: 'job1',
  userId: 'u1',
  organizationId: 'o1',
  sourceConversationId: null,
  conversationId: 'job_job1',
  title: 'Draft replies',
  instructions: 'Draft replies to unread email',
  status: 'needs_you',
  executor: 'connector',
  detail: 'Send the reply to Ali?',
  progress: 0.4,
  steps: [],
  approval: { pendingId: 'p_secret', kind: 'email_preview', question: 'Send the reply to Ali?' },
  result: null,
  spokenSummary: null,
  error: null,
  usage: {},
  sandboxId: null,
  createdAt: new Date('2026-10-23T10:00:00Z'),
  updatedAt: new Date('2026-10-23T10:00:00Z'),
  startedAt: new Date('2026-10-23T10:00:01Z'),
  finishedAt: null,
  ...over,
});

describe('agent job helpers', () => {
  it('keeps the pending action id on the server', () => {
    const dto = toAgentJobDto(record());
    expect(dto.approval).toEqual({ kind: 'email_preview', question: 'Send the reply to Ali?' });
    expect(JSON.stringify(dto)).not.toContain('p_secret');
    expect(dto.createdAt).toBe('2026-10-23T10:00:00.000Z');
  });

  it('knows which statuses are still going', () => {
    expect(isActiveJob('queued')).toBe(true);
    expect(isActiveJob('needs_you')).toBe(true);
    expect(isActiveJob('done')).toBe(false);
    expect(isActiveJob('cancelled')).toBe(false);
  });

  it('gives each job its own chat session', () => {
    expect(jobConversationId('abc')).toBe('job_abc');
  });

  it('frames the task as unattended work that stops for approval', () => {
    const prompt = buildJobPrompt('  Draft replies to unread email  ');
    expect(prompt).toContain('[Background job]');
    expect(prompt).toContain('prepare it and stop');
    expect(prompt).toContain('told automatically when you finish');
    expect(prompt.endsWith('Draft replies to unread email')).toBe(true);
  });

  it('resumes after an answer', () => {
    expect(buildResumePrompt(true, 'sent')).toContain("approved it and it's done (sent)");
    expect(buildResumePrompt(false, '')).toContain('said no');
  });

  it('summarises what a confirmed action did', () => {
    expect(summarizeConfirmation({ success: true, message: 'Email sent to Ali' })).toBe(
      'Email sent to Ali',
    );
    expect(summarizeConfirmation({ success: false, error: 'token expired' })).toBe(
      'failed: token expired',
    );
    expect(summarizeConfirmation({ success: true })).toBe('done');
  });
});
