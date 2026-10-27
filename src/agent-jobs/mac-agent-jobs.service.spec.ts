import type { AgentJobRecord } from '../database/schema/agent-jobs';
import {
  MAC_AGENT_DECISION_EVENT,
  MAC_AGENT_START_EVENT,
  MAC_AGENT_STEER_EVENT,
  MAC_AGENT_STOP_EVENT,
} from '../chat/client-tools/mac-agents.service';
import { MacAgentEventsBodySchema, MacAgentJobsService } from './mac-agent-jobs.service';

// The store opens the database on import; these tests pass a fake one.
jest.mock('./agent-jobs.store', () => ({ AgentJobsStore: class {} }));

const userContext = {
  userId: 'user-1',
  organizationId: 'org-1',
  userEmail: 'u@example.com',
  userName: null,
  organizationName: null,
  role: undefined,
  permissions: [],
};

function job(over: Partial<AgentJobRecord> = {}): AgentJobRecord {
  return {
    id: 'job-1',
    userId: 'user-1',
    organizationId: 'org-1',
    sourceConversationId: null,
    conversationId: 'job_job-1',
    title: 'Claude · Fix the upload test',
    instructions: 'Fix the flaky upload test',
    status: 'queued',
    executor: 'mac_app',
    detail: 'Starting…',
    progress: null,
    steps: [],
    approval: null,
    result: null,
    spokenSummary: null,
    error: null,
    usage: {},
    sandboxId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    startedAt: null,
    finishedAt: null,
    ...over,
  };
}

function setup(online = true) {
  let current = job();
  const store = {
    start: jest.fn(async () => current),
    update: jest.fn(async (_id: string, patch: Partial<AgentJobRecord>) => {
      current = { ...current, ...patch };
      return current;
    }),
    addStep: jest.fn(async () => undefined),
  };
  const sent: Array<{ event: string; payload: unknown }> = [];
  const macAgents = {
    send: jest.fn(async (_userId: string, event: string, payload: unknown) => {
      if (!online) return false;
      sent.push({ event, payload });
      return true;
    }),
  };
  const service = new MacAgentJobsService(store as never, macAgents as never);
  return { service, store, sent, current: () => current };
}

describe('MacAgentJobsService', () => {
  it('creates a mac_app job named after the agent and tells the Mac to start it', async () => {
    const { service, store, sent, current } = setup();
    await service.start({
      userContext,
      agent: 'claude',
      project: 'collabute-desktop',
      title: 'Fix the upload test',
      task: 'Fix the flaky upload test in upload.spec.ts',
    });
    expect(store.start).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Claude · Fix the upload test', executor: 'mac_app' }),
    );
    expect(sent).toEqual([
      {
        event: MAC_AGENT_START_EVENT,
        payload: {
          jobId: 'job-1',
          agent: 'claude',
          title: 'Fix the upload test',
          task: 'Fix the flaky upload test in upload.spec.ts',
          project: 'collabute-desktop',
        },
      },
    ]);
    expect(current().detail).toBe('Starting Claude in collabute-desktop…');
  });

  it('sends computer-mode jobs without a project', async () => {
    const { service, sent, current } = setup();
    await service.start({
      userContext,
      agent: 'claude',
      mode: 'computer',
      title: 'Fill the form',
      task: 'Fill the RSVP form in Safari',
    });
    expect(sent[0]?.payload).toEqual({
      jobId: 'job-1',
      agent: 'claude',
      title: 'Fill the form',
      task: 'Fill the RSVP form in Safari',
      mode: 'computer',
    });
    expect(current().detail).toBe('Starting Claude…');
  });

  it('sends a follow-up with the earlier job to continue and what it did', async () => {
    const { service, sent, current } = setup();
    const earlier = job({
      id: 'job-0',
      instructions: 'Fix the flaky upload test',
      status: 'done',
      result: { text: 'Fixed on fix/upload.' },
    });
    await service.start({
      userContext,
      agent: 'claude',
      title: 'Open the PR',
      task: 'Now open a PR for it',
      continues: earlier,
    });
    expect(sent[0]).toEqual({
      event: MAC_AGENT_START_EVENT,
      payload: {
        jobId: 'job-1',
        agent: 'claude',
        title: 'Open the PR',
        task: 'Now open a PR for it',
        continues: 'job-0',
        previous: {
          task: 'Fix the flaky upload test',
          summary: 'Fixed on fix/upload.',
        },
      },
    });
    expect(current().detail).toBe('Claude is picking up where it left off…');

    await service.start({
      userContext,
      agent: 'grok',
      title: 'Review it',
      task: 'Review the fix',
      continues: earlier,
    });
    expect(current().detail).toBe('Grok is taking over the earlier work…');
  });

  it('fails the job at once when the Mac is gone', async () => {
    const { service, current } = setup(false);
    await service.start({
      userContext,
      agent: 'grok',
      project: 'site',
      title: 'Fix it',
      task: 'Fix the build',
    });
    expect(current()).toMatchObject({ status: 'failed', detail: 'Your Mac went offline' });
  });

  it('steers and stops only through the Mac, and records the steer', async () => {
    const { service, sent, store, current } = setup();
    await service.steer(job({ status: 'running' }), 'add a test too');
    expect(sent[0]).toEqual({
      event: MAC_AGENT_STEER_EVENT,
      payload: { jobId: 'job-1', message: 'add a test too' },
    });
    expect(store.addStep).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ label: 'You: add a test too', key: 'steer' }),
      null,
    );
    await expect(service.steer(job({ status: 'done' }), 'more')).resolves.toBe(false);

    await service.stop(job({ status: 'running' }));
    expect(sent[1]).toEqual({ event: MAC_AGENT_STOP_EVENT, payload: { jobId: 'job-1' } });
    expect(current().status).toBe('cancelled');
  });

  it('passes a decision made on another screen with the approval it answers', async () => {
    const { service, sent, current } = setup();
    await service.decide(
      job({
        status: 'needs_you',
        approval: { pendingId: 'appr-7', kind: 'command', question: 'Run bun test?' },
      }),
      true,
    );
    expect(sent[0]).toEqual({
      event: MAC_AGENT_DECISION_EVENT,
      payload: { jobId: 'job-1', approvalId: 'appr-7', approved: true },
    });
    expect(current()).toMatchObject({ status: 'running', approval: null });
  });

  it('turns reports into job updates and hands back the end', async () => {
    const { service, store } = setup();
    const { events } = MacAgentEventsBodySchema.parse({
      events: [
        { type: 'started', agent: 'claude' },
        { type: 'step', label: 'Reading upload.spec.ts', status: 'started', key: 'read' },
        { type: 'step', label: 'Reading upload.spec.ts', status: 'complete', key: 'read' },
        {
          type: 'needs_you',
          approvalId: 'a1',
          kind: 'command',
          question: 'Claude wants to run "bun test". Allow it?',
        },
      ],
    });
    const first = await service.applyEvents(job(), events);
    expect(first.done).toBeNull();
    expect(first.job).toMatchObject({
      status: 'needs_you',
      approval: { pendingId: 'a1', kind: 'command' },
      detail: 'Claude wants to run "bun test". Allow it?',
    });
    expect(first.job.steps).toHaveLength(2);
    expect(store.update).toHaveBeenCalledTimes(1);

    const second = await service.applyEvents(first.job, [
      { type: 'resumed', approved: true },
      { type: 'usage', inputTokens: 1200, outputTokens: 300 },
      { type: 'done', status: 'completed', summary: 'Fixed the race in upload.spec.ts.' },
    ]);
    expect(second.job).toMatchObject({
      status: 'running',
      approval: null,
      usage: { inputTokens: 1200, outputTokens: 300 },
    });
    expect(second.done).toEqual({
      type: 'done',
      status: 'completed',
      summary: 'Fixed the race in upload.spec.ts.',
    });
  });

  it('ignores reports for a job that already ended', async () => {
    const { service, store } = setup();
    const out = await service.applyEvents(job({ status: 'cancelled' }), [
      { type: 'done', status: 'interrupted' },
    ]);
    expect(out.done).toBeNull();
    expect(store.update).not.toHaveBeenCalled();
  });

  describe('reconcile', () => {
    const now = Date.parse('2026-10-25T12:00:00Z');
    const old = new Date(now - 10 * 60_000);
    function reconcileSetup(live: Array<{ activeJobs?: string[] }>, jobs: AgentJobRecord[]) {
      const store = {
        listForUser: jest.fn(async () => jobs),
        update: jest.fn(async (_id: string, patch: Partial<AgentJobRecord>) => ({ ...patch })),
      };
      const macAgents = { live: jest.fn(async () => live), onChange: jest.fn(() => () => {}) };
      return { service: new MacAgentJobsService(store as never, macAgents as never), store };
    }

    it('fails Mac jobs no connected Mac is running, and says why', async () => {
      const { service, store } = reconcileSetup(
        [{ activeJobs: ['job-live'] }],
        [
          job({ id: 'job-live', status: 'running', createdAt: old, updatedAt: old }),
          job({ id: 'job-lost', status: 'needs_you', createdAt: old, updatedAt: old }),
          job({ id: 'job-new', status: 'queued', createdAt: new Date(now - 5_000) }),
          job({ id: 'job-cloud', executor: 'connector', status: 'running', createdAt: old }),
          job({ id: 'job-done', status: 'done', createdAt: old }),
        ],
      );
      await expect(service.reconcile('user-1', now)).resolves.toBe(1);
      expect(store.update).toHaveBeenCalledWith(
        'job-lost',
        expect.objectContaining({
          status: 'failed',
          spokenSummary: 'The Collabute app closed while Claude was working, so it stopped.',
        }),
      );
    });

    it('waits a few minutes for a Mac that went offline', async () => {
      const recent = job({
        id: 'job-1',
        status: 'running',
        createdAt: old,
        updatedAt: new Date(now - 60_000),
      });
      const quiet = job({ id: 'job-2', status: 'running', createdAt: old, updatedAt: old });
      const { service, store } = reconcileSetup([], [recent, quiet]);
      await expect(service.reconcile('user-1', now)).resolves.toBe(1);
      expect(store.update).toHaveBeenCalledWith(
        'job-2',
        expect.objectContaining({
          detail: 'Your Mac went offline',
          spokenSummary: 'Your Mac went offline while Claude was working, so it stopped.',
        }),
      );
    });

    it("leaves jobs alone when a desktop doesn't say what it runs", async () => {
      const { service, store } = reconcileSetup(
        [{}],
        [job({ status: 'running', createdAt: old, updatedAt: old })],
      );
      await expect(service.reconcile('user-1', now)).resolves.toBe(0);
      expect(store.update).not.toHaveBeenCalled();
    });
  });
});
