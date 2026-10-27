import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppWebSocketGateway as AppWebSocketGatewayType } from './websocket.gateway';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

jest.mock('../meetings/meetings.service', () => ({
  MeetingsService: class {},
}));

// oxlint-disable-next-line typescript/no-require-imports -- load after Jest module mocks
const { AppWebSocketGateway, CLOSE_LIVE_SESSIONS_EVENT } = require('./websocket.gateway') as {
  AppWebSocketGateway: typeof AppWebSocketGatewayType;
  CLOSE_LIVE_SESSIONS_EVENT: string;
};

type ServerSideHandler = (request: unknown, ack?: (closed: boolean) => void) => void;

function setup({ serverCount = 1 }: { serverCount?: number } = {}) {
  const realtimeTranscription = {
    closeAllSessions: jest.fn().mockResolvedValue(undefined),
    closeAllActiveSessions: jest.fn().mockResolvedValue(undefined),
  };
  const handlers = new Map<string, ServerSideHandler>();
  const sockets = [{ conn: { close: jest.fn() } }, { conn: { close: jest.fn() } }];
  const engineOpts: {
    allowRequest?: (request: unknown, callback: (err: string, ok: boolean) => void) => void;
  } = {};
  const namespace = {
    on: jest.fn((event: string, handler: ServerSideHandler) => handlers.set(event, handler)),
    adapter: { serverCount: jest.fn().mockResolvedValue(serverCount) },
    serverSideEmitWithAck: jest.fn().mockResolvedValue([true]),
    sockets: new Map(sockets.map((socket, index) => [`socket-${index}`, socket])),
    server: { engine: { opts: engineOpts } },
  };

  const gateway = new AppWebSocketGateway(
    {} as ConstructorParameters<typeof AppWebSocketGateway>[0],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[1],
    realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[3],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[5],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[6],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[7],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[8],
    { attach: jest.fn(), markOnline: jest.fn(), markOffline: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[9],
    { attach: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[10],
  );
  (gateway as unknown as { _server: unknown })._server = namespace;
  gateway.afterInit(namespace as never);

  return { gateway, namespace, realtimeTranscription, handlers, sockets, engineOpts };
}

describe('AppWebSocketGateway across replicas', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('closes only local sessions when it is the only replica', async () => {
    const { gateway, namespace, realtimeTranscription } = setup({ serverCount: 1 });

    await gateway.closeLiveSessionsEverywhere('meeting-1', 2);

    expect(realtimeTranscription.closeAllSessions).toHaveBeenCalledWith('meeting-1', 2);
    expect(namespace.serverSideEmitWithAck).not.toHaveBeenCalled();
  });

  it('asks every other replica to close and waits for their acknowledgements', async () => {
    const { gateway, namespace, realtimeTranscription } = setup({ serverCount: 2 });
    let ackRemote: ((replies: unknown[]) => void) | undefined;
    namespace.serverSideEmitWithAck.mockReturnValue(
      new Promise((resolveReplies) => {
        ackRemote = resolveReplies;
      }),
    );

    let settled = false;
    const closing = gateway.closeLiveSessionsEverywhere('meeting-1').then(() => {
      settled = true;
    });
    await new Promise((resolveTick) => setImmediate(resolveTick));

    expect(realtimeTranscription.closeAllSessions).toHaveBeenCalledWith('meeting-1', 0);
    expect(namespace.serverSideEmitWithAck).toHaveBeenCalledWith(CLOSE_LIVE_SESSIONS_EVENT, {
      meetingId: 'meeting-1',
      generation: 0,
    });
    expect(settled).toBe(false);

    ackRemote?.([true]);
    await closing;
    expect(settled).toBe(true);
  });

  it('does not fail ending a meeting when other replicas cannot be reached', async () => {
    const { gateway, namespace } = setup({ serverCount: 3 });
    namespace.serverSideEmitWithAck.mockRejectedValue(new Error('operation has timed out'));

    await expect(gateway.closeLiveSessionsEverywhere('meeting-1')).resolves.toBeUndefined();
  });

  it('stops waiting for a replica that never answers', async () => {
    jest.useFakeTimers();
    const { gateway, namespace } = setup({ serverCount: 2 });
    namespace.serverSideEmitWithAck.mockReturnValue(new Promise(() => {}));

    const closing = gateway.closeLiveSessionsEverywhere('meeting-1');
    await jest.advanceTimersByTimeAsync(12_000);

    await expect(closing).resolves.toBeUndefined();
  });

  it('still surfaces a local flush failure', async () => {
    const { gateway, realtimeTranscription } = setup({ serverCount: 2 });
    realtimeTranscription.closeAllSessions.mockRejectedValue(new Error('flush failed'));

    await expect(gateway.closeLiveSessionsEverywhere('meeting-1')).rejects.toThrow('flush failed');
  });

  it('closes local sessions when another replica asks', async () => {
    const { handlers, realtimeTranscription } = setup();
    const ack = jest.fn();

    handlers.get(CLOSE_LIVE_SESSIONS_EVENT)?.({ meetingId: 'meeting-1', generation: 4 }, ack);
    await new Promise((resolveTick) => setImmediate(resolveTick));

    expect(realtimeTranscription.closeAllSessions).toHaveBeenCalledWith('meeting-1', 4);
    expect(ack).toHaveBeenCalledWith(true);
  });

  it('rejects malformed close requests from other replicas', () => {
    const { handlers, realtimeTranscription } = setup();
    const ack = jest.fn();

    handlers.get(CLOSE_LIVE_SESSIONS_EVENT)?.({ meetingId: '', generation: 'x' }, ack);

    expect(realtimeTranscription.closeAllSessions).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith(false);
  });

  it('drains by refusing handshakes, dropping transports, and flushing live sessions', async () => {
    const { gateway, sockets, engineOpts, realtimeTranscription } = setup();

    await gateway.drain();

    const callback = jest.fn();
    engineOpts.allowRequest?.({}, callback);
    expect(callback).toHaveBeenCalledWith(expect.any(String), false);
    for (const socket of sockets) {
      expect(socket.conn.close).toHaveBeenCalled();
    }
    expect(realtimeTranscription.closeAllActiveSessions).toHaveBeenCalled();
  });

  it('only accepts the websocket transport, since replicas have no sticky sessions', () => {
    const source = readFileSync(resolve(__dirname, 'websocket.gateway.ts'), 'utf8');
    expect(source).toContain("transports: ['websocket']");
  });
});
