import type { AgentJobRecord } from '../database/schema/agent-jobs';
import type { MacAgentsPresence } from './client-tools/mac-agents.service';
import { buildMacAgentTools, macAgentsPrompt } from './mac-agent-tools';

const userContext = {
  userId: 'user-1',
  organizationId: 'org-1',
  userEmail: 'u@example.com',
  userName: null,
  organizationName: null,
  role: undefined,
  permissions: [],
};

const presence: MacAgentsPresence = {
  agents: [
    { id: 'claude', signedIn: true },
    { id: 'grok', signedIn: true },
    { id: 'codex', signedIn: false },
  ],
  projects: [
    { name: 'collabute-desktop', repo: 'collabute/collabute-desktop' },
    { name: 'collabute-meeting-service', repo: 'collabute/collabute-meeting-service' },
  ],
};

const record = (over: Partial<AgentJobRecord>): AgentJobRecord =>
  ({
    id: 'job-1',
    userId: 'user-1',
    title: 'Claude · Fix it',
    status: 'running',
    executor: 'mac_app',
    steps: [],
    approval: null,
    result: null,
    error: null,
    detail: 'Reading files',
    ...over,
  }) as AgentJobRecord;

function setup(jobs: AgentJobRecord[] = [], startStatus: AgentJobRecord['status'] = 'queued') {
  const macJobs = {
    start: jest.fn(async () => record({ id: 'job-9', status: startStatus })),
    steer: jest.fn(async () => true),
    stop: jest.fn(async (job: AgentJobRecord) => ({ ...job, status: 'cancelled' })),
    decide: jest.fn(async (job: AgentJobRecord) => ({ ...job, status: 'running' })),
  };
  const store = {
    getForUser: jest.fn(
      async (_u: string, id: string) => jobs.find((job) => job.id === id) ?? null,
    ),
    listForUser: jest.fn(async () => jobs),
  };
  const tools = buildMacAgentTools({
    presence,
    userContext,
    conversationId: 'chat-1',
    jobs: macJobs as never,
    store,
  });
  const run = (name: string, args: unknown) =>
    tools[name].execute!(tools[name].inputSchema.parse(args), {} as never);
  return { tools, run, macJobs };
}

describe('Mac agent tools', () => {
  it('names the signed-in agents and projects for the model', () => {
    const { tools } = setup();
    expect(tools.delegateToAgent.description).toContain('signed in: Claude, Grok');
    expect(tools.delegateToAgent.description).toContain(
      'collabute-desktop, collabute-meeting-service',
    );
  });

  it('starts a job with the matched project and agent', async () => {
    const { run, macJobs } = setup();
    const out = await run('delegateToAgent', {
      title: 'Fix the upload test',
      task: 'Fix the flaky upload test in the desktop app',
      project: 'desktop',
    });
    expect(out).toEqual({
      started: true,
      jobId: 'job-9',
      agent: 'Claude',
      project: 'collabute-desktop',
    });
    expect(macJobs.start).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'claude',
        project: 'collabute-desktop',
        sourceConversationId: 'chat-1',
      }),
    );
  });

  it('asks which project when it is unclear', async () => {
    const { run, macJobs } = setup();
    const out = await run('delegateToAgent', {
      title: 'Fix the upload test',
      task: 'Fix the flaky upload test',
    });
    expect(out).toMatchObject({
      started: false,
      needsProject: true,
      projects: ['collabute-desktop', 'collabute-meeting-service'],
    });
    expect(macJobs.start).not.toHaveBeenCalled();
  });

  it('says when the named agent is not signed in', async () => {
    const { run } = setup();
    const out = await run('delegateToAgent', {
      title: 'Fix the upload test',
      task: 'Fix the flaky upload test',
      agent: 'codex',
      project: 'desktop',
    });
    expect(out).toEqual({
      started: false,
      error: "Codex isn't signed in on the Mac. Signed in: Claude, Grok.",
    });
  });

  it('reports a Mac that went offline before the start', async () => {
    const { run } = setup([], 'failed');
    await expect(
      run('delegateToAgent', {
        title: 'Fix it now',
        task: 'Fix the build please',
        project: 'desktop',
      }),
    ).resolves.toMatchObject({ started: false });
  });

  it('steers, stops and checks the latest run on the Mac', async () => {
    const running = record({
      id: 'job-2',
      steps: [{ label: 'Running bun test', status: 'started', at: '' }],
    });
    const { run, macJobs } = setup([record({ id: 'cloud', executor: 'connector' }), running]);
    await expect(run('steerAgentJob', { message: 'add a test too' })).resolves.toEqual({
      ok: true,
      job: 'Claude · Fix it',
    });
    expect(macJobs.steer).toHaveBeenCalledWith(running, 'add a test too');
    await expect(run('checkAgentJob', {})).resolves.toMatchObject({
      ok: true,
      now: 'Reading files',
      lastSteps: ['Running bun test'],
    });
    await expect(run('stopAgentJob', {})).resolves.toEqual({
      ok: true,
      stopped: 'Claude · Fix it',
    });
    expect(macJobs.stop).toHaveBeenCalledWith(running);
  });

  it('has nothing to steer when no agent runs', async () => {
    const { run } = setup([record({ status: 'done' })]);
    await expect(run('steerAgentJob', { message: 'go on' })).resolves.toMatchObject({ ok: false });
  });
});

describe('macAgentsPrompt', () => {
  it('names the runs in progress so a new chat can steer or stop them', () => {
    const prompt = macAgentsPrompt([
      record({ id: 'job-1', status: 'needs_you', title: 'Claude · Add subtract' }),
      record({ id: 'job-2', status: 'done' }),
      record({ id: 'cloud', executor: 'connector' }),
    ]);
    expect(prompt).toContain('"Claude · Add subtract" (jobId job-1, waiting for a yes or no)');
    expect(prompt).not.toContain('job-2');
    expect(prompt).not.toContain('jobId cloud');
    expect(prompt).toContain('steerAgentJob');
  });
});

describe('answerAgentJob', () => {
  it("passes the user's answer to the run that is waiting", async () => {
    const waiting = record({
      id: 'job-3',
      status: 'needs_you',
      approval: { pendingId: 'a1', kind: 'command', question: 'Run bun test?' },
    });
    const { run, macJobs } = setup([waiting]);
    await expect(run('answerAgentJob', { approve: true })).resolves.toMatchObject({
      ok: true,
      answered: 'yes',
    });
    expect(macJobs.decide).toHaveBeenCalledWith(waiting, true);
  });
});

describe('delegateToAgent in computer mode', () => {
  it('starts without a project when none was named', async () => {
    const { run, macJobs } = setup();
    const out = await run('delegateToAgent', {
      title: 'Add a row in Numbers',
      task: 'Add a row for the Lisbon trip to my Budget sheet in Numbers',
      mode: 'computer',
    });
    expect(out).toMatchObject({ started: true, agent: 'Claude' });
    expect(macJobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'computer', project: undefined }),
    );
  });
});
