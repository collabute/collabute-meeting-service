import type { AppWebSocketGateway as AppWebSocketGatewayType } from './websocket.gateway';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));
jest.mock('../meetings/meetings.service', () => ({ MeetingsService: class {} }));
jest.mock('../database', () => ({ DrizzleService: class {}, meetings: {} }));

// oxlint-disable-next-line typescript/no-require-imports -- load after Jest module mocks
const { AppWebSocketGateway } = require('./websocket.gateway') as {
  AppWebSocketGateway: typeof AppWebSocketGatewayType;
};

type Args = ConstructorParameters<typeof AppWebSocketGateway>;

function setup() {
  const macAgents = {
    attach: jest.fn(),
    report: jest.fn().mockResolvedValue(undefined),
    markOffline: jest.fn().mockResolvedValue(undefined),
  };
  const gateway = new AppWebSocketGateway(
    ...(Array.from({ length: 10 }, () => ({})) as unknown as [
      Args[0],
      Args[1],
      Args[2],
      Args[3],
      Args[4],
      Args[5],
      Args[6],
      Args[7],
      Args[8],
      Args[9],
    ]),
    macAgents as unknown as Args[10],
  );
  return { gateway, macAgents };
}

function socket(data: Record<string, unknown>) {
  const handlers = new Map<string, () => void>();
  return {
    id: 'sock-1',
    data,
    once: jest.fn((event: string, handler: () => void) => handlers.set(event, handler)),
    disconnect: () => handlers.get('disconnect')?.(),
  };
}

const presence = {
  agents: [{ id: 'claude', version: '2.1.0', signedIn: true }],
  projects: [{ name: 'collabute-desktop', repo: 'collabute/collabute-desktop' }],
};

describe('AppWebSocketGateway Mac agents presence', () => {
  it('keeps what a signed-in desktop reports, and drops it on disconnect', async () => {
    const { gateway, macAgents } = setup();
    const client = socket({ authenticated: true, userId: 'user-1' });

    await expect(gateway.handleMacAgentsPresence(client as never, presence)).resolves.toEqual({
      ok: true,
    });
    expect(macAgents.report).toHaveBeenCalledWith(
      'user-1',
      'sock-1',
      expect.objectContaining({ agents: presence.agents }),
      expect.any(Number),
    );

    // A second report updates the same entry without another disconnect hook.
    await gateway.handleMacAgentsPresence(client as never, { ...presence, projects: [] });
    expect(client.once).toHaveBeenCalledTimes(1);

    client.disconnect();
    expect(macAgents.markOffline).toHaveBeenCalledWith('user-1', 'sock-1');
  });

  it('ignores unauthenticated sockets, Flow in Chrome, and bad reports', async () => {
    const { gateway, macAgents } = setup();
    await expect(
      gateway.handleMacAgentsPresence(socket({ userId: 'user-1' }) as never, presence),
    ).resolves.toEqual({ ok: false });
    await expect(
      gateway.handleMacAgentsPresence(
        socket({
          authenticated: true,
          userId: 'user-1',
          browserExtension: { installationId: 'i' },
        }) as never,
        presence,
      ),
    ).resolves.toEqual({ ok: false });
    await expect(
      gateway.handleMacAgentsPresence(socket({ authenticated: true, userId: 'user-1' }) as never, {
        agents: [{ id: 'cursor', signedIn: true }],
      }),
    ).resolves.toEqual({ ok: false });
    expect(macAgents.report).not.toHaveBeenCalled();
  });
});
