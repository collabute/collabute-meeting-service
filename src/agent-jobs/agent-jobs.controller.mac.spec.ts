import type { AgentJobRecord } from '../database/schema/agent-jobs';
import { AgentJobsController } from './agent-jobs.controller';
import { MacAgentJobsService } from './mac-agent-jobs.service';

// jest hoists these above the imports.

jest.mock('./agent-jobs.store', () => ({ AgentJobsStore: class {} }));
jest.mock('../agent-sandbox/agent-sandbox.service', () => ({ AgentSandboxService: class {} }));
jest.mock('../chat/voice-turn.service', () => ({ VoiceTurnService: class {} }));
jest.mock('../chat/home-chat-history.service', () => ({ HomeChatHistoryService: class {} }));
jest.mock('../websocket/websocket.service', () => ({ WebSocketService: class {} }));
jest.mock('../inngest/inngest.client', () => ({ inngest: { send: jest.fn() } }));

const user = { id: 'user-1', organizationId: 'org-1' } as never;

function setup(initial: Partial<AgentJobRecord>) {
  let current = {
    id: 'job-1',
    userId: 'user-1',
    organizationId: 'org-1',
    conversationId: 'job_job-1',
    title: 'Claude · Fix the upload test',
    instructions: 'Fix the flaky upload test',
    status: 'running',
    executor: 'mac_app',
    steps: [],
    usage: {},
    approval: null,
    createdAt: new Date(),
    startedAt: new Date(),
    finishedAt: null,
    ...initial,
  } as AgentJobRecord;
  const store = {
    getForUser: jest.fn(async () => current),
    get: jest.fn(async () => current),
    update: jest.fn(async (_id: string, patch: Partial<AgentJobRecord>) => {
      current = { ...current, ...patch };
      return current;
    }),
  };
  const macAgents = { send: jest.fn(async () => true) };
  const macJobs = new MacAgentJobsService(store as never, macAgents as never);
  const voice = {
    jobDoneLine: jest.fn(async () => ({
      spoken: 'Claude fixed the upload test.',
      title: 'Upload test fixed',
      detail: 'Fixed the race in upload.spec.ts',
    })),
  };
  const homeChat = { appendTurn: jest.fn(async () => undefined) };
  const inbox = { isAvailable: () => false };
  const controller = new AgentJobsController(
    store as never,
    {} as never,
    macJobs,
    voice as never,
    homeChat as never,
    inbox as never,
    {} as never,
  );
  return { controller, store, voice, homeChat, macAgents, current: () => current };
}

describe('AgentJobsController for jobs on the Mac', () => {
  it('finishes a completed run with the line Flow speaks and a receipt', async () => {
    const { controller, voice, homeChat, current } = setup({});
    const dto = await controller.events(user, 'job-1', {
      events: [{ type: 'done', status: 'completed', summary: 'Fixed the race in upload.spec.ts.' }],
    });
    expect(voice.jobDoneLine).toHaveBeenCalledWith(
      'Fix the flaky upload test',
      'Fixed the race in upload.spec.ts.',
      false,
      'Claude · Fix the upload test',
    );
    expect(homeChat.appendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'job_job-1',
        userContent: 'Fix the flaky upload test',
        assistantContent: 'Fixed the race in upload.spec.ts.',
      }),
    );
    expect(current()).toMatchObject({
      status: 'done',
      spokenSummary: 'Claude fixed the upload test.',
      detail: 'Fixed the race in upload.spec.ts',
      progress: 1,
    });
    expect(dto.status).toBe('done');
  });

  it('marks an interrupted run stopped without a spoken line', async () => {
    const { controller, voice, current } = setup({});
    await controller.events(user, 'job-1', { events: [{ type: 'done', status: 'interrupted' }] });
    expect(voice.jobDoneLine).not.toHaveBeenCalled();
    expect(current().status).toBe('cancelled');
  });

  it('sends approve, deny and cancel to the Mac instead of the workflow', async () => {
    const { controller, macAgents, current } = setup({
      status: 'needs_you',
      approval: { pendingId: 'a1', kind: 'command', question: 'Run bun test?' },
    });
    await controller.approve(user, 'job-1');
    expect(macAgents.send).toHaveBeenCalledWith('user-1', 'local-agent:decision', {
      jobId: 'job-1',
      approvalId: 'a1',
      approved: true,
    });
    expect(current().status).toBe('running');
    await controller.cancel(user, 'job-1');
    expect(macAgents.send).toHaveBeenLastCalledWith('user-1', 'local-agent:stop', {
      jobId: 'job-1',
    });
    expect(current().status).toBe('cancelled');
  });

  it('refuses reports for jobs that do not run on the Mac', async () => {
    const { controller } = setup({ executor: 'connector' });
    await expect(
      controller.events(user, 'job-1', { events: [{ type: 'started', agent: 'claude' }] }),
    ).rejects.toThrow('does not run on your Mac');
  });
});
