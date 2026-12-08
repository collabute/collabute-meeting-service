import {
  MAC_AGENT_START_EVENT,
  MacAgentsPresenceSchema,
  MacAgentsService,
  pickMacAgent,
  pickMacProject,
  type MacAgentsPresence,
} from './mac-agents.service';

function fakeRedis() {
  const hashes = new Map<string, Map<string, string>>();
  return {
    isAvailable: () => true,
    hset: jest.fn(async (key: string, field: string, value: string) => {
      if (!hashes.has(key)) hashes.set(key, new Map());
      hashes.get(key)!.set(field, value);
    }),
    hdel: jest.fn(async (key: string, field: string) => {
      hashes.get(key)?.delete(field);
    }),
    hgetall: jest.fn(async (key: string) => Object.fromEntries(hashes.get(key) ?? new Map())),
    expire: jest.fn(async () => undefined),
  };
}

const presence = (over: Partial<MacAgentsPresence> = {}): MacAgentsPresence => ({
  agents: [
    { id: 'codex', version: '0.163.0', signedIn: false },
    { id: 'claude', version: '2.1.0', signedIn: true },
    { id: 'grok', version: '1.0.70', signedIn: true },
  ],
  projects: [
    { name: 'collabute-desktop', repo: 'collabute/collabute-desktop' },
    { name: 'collabute-meeting-service', repo: 'collabute/collabute-meeting-service' },
    { name: 'site', repo: 'muper/landing-page' },
  ],
  ...over,
});

describe('MacAgentsService', () => {
  it('uses the newest live desktop and only counts signed-in agents', async () => {
    const redis = fakeRedis();
    const service = new MacAgentsService(redis as never);
    const now = Date.now();
    await service.report('user-1', 'old', presence({ projects: [] }), now - 10_000);
    await service.report('user-1', 'new', presence(), now);
    await redis.hset(
      'mac-agents:sockets:user-1',
      'stale',
      JSON.stringify({ connectedAt: now + 1, seenAt: now - 120_000, presence: presence() }),
    );

    await expect(service.current('user-1')).resolves.toMatchObject({ socketId: 'new' });
    await expect(service.available('user-1')).resolves.toMatchObject({
      projects: expect.arrayContaining([expect.objectContaining({ name: 'site' })]),
    });

    await service.report(
      'user-2',
      'sock',
      presence({ agents: [{ id: 'codex', signedIn: false }] }),
      now,
    );
    await expect(service.available('user-2')).resolves.toBeNull();
  });

  it('is offline once the socket disconnects, and sends nothing then', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    const emit = jest.fn();
    service.attach({ to: jest.fn(() => ({ emit })) } as never);
    await service.report('user-1', 'sock', presence(), Date.now());
    await service.markOffline('user-1', 'sock');

    await expect(service.send('user-1', MAC_AGENT_START_EVENT, {})).resolves.toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });

  it('sends run commands to the live desktop socket only', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    service.attach({ to } as never);
    await service.report('user-1', 'sock', presence(), Date.now());

    await expect(service.send('user-1', MAC_AGENT_START_EVENT, { jobId: 'j1' })).resolves.toBe(
      true,
    );
    expect(to).toHaveBeenCalledWith('sock');
    expect(emit).toHaveBeenCalledWith(MAC_AGENT_START_EVENT, { jobId: 'j1' });
  });
});

describe('Mac control presence', () => {
  const control = { version: 1, accessibility: true, screenRecording: false };

  it('accepts the macControl field and keeps the rest when it is malformed', () => {
    expect(
      MacAgentsPresenceSchema.parse({ ...presence(), macControl: control }).macControl,
    ).toEqual(control);
    const bad = MacAgentsPresenceSchema.safeParse({
      ...presence(),
      macControl: { version: 'one', accessibility: 'yes' },
    });
    expect(bad.success).toBe(true);
    expect(bad.success && bad.data.macControl).toBeUndefined();
    expect(bad.success && bad.data.agents).toHaveLength(3);
    // Older desktops send none.
    expect(MacAgentsPresenceSchema.parse(presence()).macControl).toBeUndefined();
  });

  it('finds the newest desktop with Mac control, even with no agent signed in', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    const now = Date.now();
    const noAgents = presence({ agents: [{ id: 'codex', signedIn: false }] });
    await service.report('user-1', 'old', { ...noAgents, macControl: control }, now - 5_000);
    await service.report('user-1', 'newest-no-control', presence(), now);

    await expect(service.available('user-1')).resolves.not.toBeNull();
    await expect(service.macControl('user-1')).resolves.toEqual({
      socketId: 'old',
      capability: control,
    });

    await service.report('user-2', 'sock', noAgents, now);
    await expect(service.macControl('user-2')).resolves.toBeNull();
    await service.report('user-3', 'sock', { ...noAgents, macControl: control }, now);
    await expect(service.available('user-3')).resolves.toBeNull();
    await expect(service.macControl('user-3')).resolves.toMatchObject({ socketId: 'sock' });
  });

  it('waits for the desktop ack on its socket, with the timeout', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    const emitWithAck = jest.fn().mockResolvedValue([{ ok: true, result: { apps: [] } }]);
    const timeout = jest.fn(() => ({ emitWithAck }));
    const to = jest.fn(() => ({ timeout }));
    service.attach({ to } as never);

    await expect(
      service.emitWithAck('sock', 'mac-control:call', { callId: 'c1' }, 25_000),
    ).resolves.toEqual({ kind: 'ack', response: { ok: true, result: { apps: [] } } });
    expect(to).toHaveBeenCalledWith('sock');
    expect(timeout).toHaveBeenCalledWith(25_000);
    expect(emitWithAck).toHaveBeenCalledWith('mac-control:call', { callId: 'c1' });

    // The socket is gone: no client answered.
    emitWithAck.mockResolvedValueOnce([]);
    await expect(service.emitWithAck('sock', 'e', {}, 1_000)).resolves.toEqual({ kind: 'offline' });

    emitWithAck.mockRejectedValueOnce(
      Object.assign(new Error('operation has timed out'), { responses: [] }),
    );
    await expect(service.emitWithAck('sock', 'e', {}, 1_000)).resolves.toEqual({ kind: 'timeout' });

    // The desktop answered but a server count came late.
    emitWithAck.mockRejectedValueOnce(
      Object.assign(new Error('operation has timed out'), {
        responses: [{ ok: true, result: {} }],
      }),
    );
    await expect(service.emitWithAck('sock', 'e', {}, 1_000)).resolves.toEqual({
      kind: 'ack',
      response: { ok: true, result: {} },
    });
  });

  it('is offline before the gateway is attached', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    await expect(service.emitWithAck('sock', 'e', {}, 1_000)).resolves.toEqual({ kind: 'offline' });
  });

  it('stops waiting when the turn is stopped, and sends nothing once it is', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    const emitWithAck = jest.fn(() => new Promise<unknown>(() => undefined));
    service.attach({ to: () => ({ timeout: () => ({ emitWithAck }) }) } as never);

    const controller = new AbortController();
    const waiting = service.emitWithAck('sock', 'e', {}, 25_000, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toEqual({ kind: 'aborted' });
    expect(emitWithAck).toHaveBeenCalledTimes(1);

    await expect(service.emitWithAck('sock', 'e', {}, 25_000, controller.signal)).resolves.toEqual({
      kind: 'aborted',
    });
    expect(emitWithAck).toHaveBeenCalledTimes(1);
  });

  it('tells whether the socket that held a call is still live with Mac control', async () => {
    const service = new MacAgentsService(fakeRedis() as never);
    const now = Date.now();
    await service.report('user-1', 'held', { ...presence(), macControl: control }, now);
    await service.report('user-1', 'plain', presence(), now);
    await expect(service.macControlSocketLive('user-1', 'held')).resolves.toBe(true);
    await expect(service.macControlSocketLive('user-1', 'plain')).resolves.toBe(false);
    await expect(service.macControlSocketLive('user-1', 'gone')).resolves.toBe(false);
    await expect(service.macControlSocketLive('user-2', 'held')).resolves.toBe(false);
    await service.markOffline('user-1', 'held');
    await expect(service.macControlSocketLive('user-1', 'held')).resolves.toBe(false);
  });
});

describe('pickMacAgent', () => {
  it('takes the named agent only when it is signed in', () => {
    expect(pickMacAgent(presence(), 'grok')).toBe('grok');
    expect(pickMacAgent(presence(), 'codex')).toBeNull();
  });

  it('uses the preferred agent, else Claude, Codex, Grok in that order', () => {
    expect(pickMacAgent(presence({ preferred: 'grok' }), 'auto')).toBe('grok');
    expect(pickMacAgent(presence({ preferred: 'codex' }), 'auto')).toBe('claude');
    expect(pickMacAgent(presence(), undefined)).toBe('claude');
  });
});

describe('pickMacProject', () => {
  it('matches names and repos loosely', () => {
    expect(pickMacProject(presence(), 'Collabute Desktop')).toEqual({
      project: 'collabute-desktop',
    });
    expect(pickMacProject(presence(), 'the meeting service')).toEqual({
      project: 'collabute-meeting-service',
    });
    expect(pickMacProject(presence(), 'meeting-service')).toEqual({
      project: 'collabute-meeting-service',
    });
    expect(pickMacProject(presence(), 'landing page')).toEqual({ project: 'site' });
  });

  it('asks when it is unclear and uses the only project when there is one', () => {
    expect(pickMacProject(presence(), 'collabute')).toEqual({
      choices: ['collabute-desktop', 'collabute-meeting-service'],
    });
    expect(pickMacProject(presence(), undefined)).toEqual({
      choices: ['collabute-desktop', 'collabute-meeting-service', 'site'],
    });
    expect(
      pickMacProject(presence({ projects: [{ name: 'api', repo: null }] }), undefined),
    ).toEqual({ project: 'api' });
  });
});
