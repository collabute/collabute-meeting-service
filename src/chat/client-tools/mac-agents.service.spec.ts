import {
  MAC_AGENT_START_EVENT,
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
