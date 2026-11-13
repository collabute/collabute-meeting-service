import { AppWebSocketGateway } from './websocket.gateway';
import { WebSocketService } from './websocket.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  let registered: ((payload: any) => void) | undefined;
  const emitted: Array<{ text: string; isFinal: boolean }> = [];
  const routed: Array<{ room: 'main' | 'interim'; id: string; text: string }> = [];
  const checks: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const gateway = Object.create(AppWebSocketGateway.prototype) as any;
  gateway.realtimeTranscription = {
    hasCallback: () => false,
    registerCallback: (_m: string, cb: (payload: any) => void) => {
      registered = cb;
    },
  };
  const record = (room: 'main' | 'interim') => (_m: string, payload: any) => {
    emitted.push({ text: payload.text, isFinal: payload.isFinal });
    routed.push({ room, id: payload.id, text: payload.text });
  };
  gateway.wsService = {
    emitRealtimeTranscript: record('main'),
    emitInterimTranscript: record('interim'),
  };
  gateway.ownership = {
    assertLocalFence: jest.fn(
      () => new Promise<void>((resolve, reject) => checks.push({ resolve, reject })),
    ),
  };
  const fence = { provenance: {}, occurrenceId: 'o', meetingId: 'm1', fence: {} };
  gateway.ensureCallbackRegistered('m1', 'org', 1, fence);
  const send = (text: string, isFinal: boolean, id = 'line-1') =>
    registered!({ id, meetingId: 'm1', text, isFinal, source: 'system', speaker: 'them-0' });
  const settleAll = async () => {
    for (let i = 0; i < 10; i += 1) {
      checks.shift()?.resolve();
      await flush();
    }
  };
  return { send, emitted, routed, gateway, checks, settleAll };
}

describe('AppWebSocketGateway fenced transcript delivery', () => {
  it('keeps interim and final for one line in order even when an earlier check is slower', async () => {
    const { send, emitted, gateway, settleAll } = setup();
    send('hello', false);
    send('hello there', true);
    await flush();
    // The final's check must not even start until the interim is out.
    expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(1);
    expect(emitted).toEqual([]);
    await settleAll();
    expect(emitted).toEqual([
      { text: 'hello', isFinal: false },
      { text: 'hello there', isFinal: true },
    ]);
  });

  it('reuses a recent check for interims but always re-checks finals', async () => {
    const { send, gateway, settleAll } = setup();
    send('a', false);
    send('a b', false);
    send('a b c', false);
    send('a b c d', true);
    await settleAll();
    expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(2);
  });

  it('drops a payload whose fence fails', async () => {
    const { send, emitted, checks, settleAll } = setup();
    send('old', true);
    send('new', true);
    await flush();
    checks.shift()!.reject(new Error('stale'));
    await settleAll();
    expect(emitted).toEqual([{ text: 'new', isFinal: true }]);
  });
});

describe('AppWebSocketGateway fenced transcript delivery timeout', () => {
  it('drops a payload whose check hangs, so later lines still arrive', async () => {
    jest.useFakeTimers();
    try {
      const { send, emitted, checks } = setup();
      send('stuck', true);
      send('next', true);
      await jest.advanceTimersByTimeAsync(5_000);
      checks.shift(); // the hung one never settles
      checks.shift()?.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(emitted).toEqual([{ text: 'next', isFinal: true }]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('AppWebSocketGateway fenced transcript delivery while checks are slow', () => {
  it('keeps one interim per line queued behind a hung check instead of every update', async () => {
    jest.useFakeTimers();
    try {
      const { send, emitted, gateway, checks } = setup();
      send('w', false);
      for (let i = 1; i <= 100; i += 1) send(`w ${i}`, false);
      send('x', false, 'line-2');
      send('x y', false, 'line-2');
      await jest.advanceTimersByTimeAsync(0);
      expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(1);

      // The hung check gives up; the newest interim for line-1 is checked next.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(2);
      checks[1].resolve();
      await jest.advanceTimersByTimeAsync(0);
      // line-2's newest interim reuses that fresh check.
      expect(emitted).toEqual([
        { text: 'w 100', isFinal: false },
        { text: 'x y', isFinal: false },
      ]);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops a queued interim once its final arrives, keeps finals in order, and never sends an interim after its final', async () => {
    const { send, emitted, gateway, settleAll } = setup();
    send('one', false, 'l1');
    send('one.', true, 'l1');
    send('two', false, 'l2');
    send('two more', false, 'l2');
    send('two!', true, 'l2');
    send('three.', true, 'l3');
    send('one, late', false, 'l1');
    await settleAll();
    expect(emitted).toEqual([
      { text: 'one', isFinal: false },
      { text: 'one.', isFinal: true },
      { text: 'two!', isFinal: true },
      { text: 'three.', isFinal: true },
    ]);
    expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(4);
  });

  it('re-checks every final in order when each check times out', async () => {
    jest.useFakeTimers();
    try {
      const { send, emitted, gateway, checks } = setup();
      send('a.', true, 'l1');
      send('b.', true, 'l2');
      send('c.', true, 'l3');
      await jest.advanceTimersByTimeAsync(5_000);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(gateway.ownership.assertLocalFence).toHaveBeenCalledTimes(3);
      checks[2].resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(emitted).toEqual([{ text: 'c.', isFinal: true }]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends interims and empty finals only to the interim room', async () => {
    const { send, routed, settleAll } = setup();
    for (const [text, isFinal, id] of [
      ['hi', false, 'l1'],
      ['hi there.', true, 'l1'],
      ['uh', false, 'l2'],
      ['', true, 'l2'],
    ] as const) {
      send(text, isFinal, id);
      await settleAll();
    }
    expect(routed).toEqual([
      { room: 'interim', id: 'l1', text: 'hi' },
      { room: 'main', id: 'l1', text: 'hi there.' },
      { room: 'interim', id: 'l2', text: 'uh' },
      { room: 'interim', id: 'l2', text: '' },
    ]);
  });
});

describe('AppWebSocketGateway transcript rooms', () => {
  function roomsSetup() {
    let registered: ((payload: any) => void) | undefined;
    const clients: any[] = [];
    const server = {
      to: (room: string) => ({
        emit: (_event: string, payload: any) => {
          for (const client of clients) if (client.rooms.has(room)) client.received.push(payload);
        },
      }),
    };
    const meeting = { id: 'm1', organizationId: 'org', status: 'IN_PROGRESS', actualStart: null };
    const gateway = Object.create(AppWebSocketGateway.prototype) as any;
    gateway.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    gateway.firstAcceptedAudioChunkLoggedMeetings = new Set<string>();
    gateway.drizzle = {
      db: {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [meeting] }) }) }),
      },
    };
    gateway.wsService = new WebSocketService({ server } as any);
    gateway.realtimeTranscription = {
      providerName: 'test',
      isAvailable: () => true,
      hasCallback: () => registered !== undefined,
      registerCallback: (_m: string, cb: (payload: any) => void) => {
        registered = cb;
      },
      processAudioChunk: jest.fn(async () => undefined),
    };
    const client = (id: string) => {
      const socket = {
        id,
        data: { authenticated: true, organizationId: 'org' } as Record<string, unknown>,
        rooms: new Set<string>(),
        received: [] as any[],
        join: async (room: string) => {
          socket.rooms.add(room);
        },
        emit: jest.fn(),
      };
      clients.push(socket);
      return socket;
    };
    const line = (id: string, text: string, isFinal: boolean) => ({
      id,
      meetingId: 'm1',
      text,
      isFinal,
      source: 'system',
      speaker: 'them-0',
    });
    return { gateway, client, line, send: (payload: any) => registered!(payload) };
  }

  it('gives old clients no interim or empty lines and capable clients every line exactly once', async () => {
    const { gateway, client, line, send } = roomsSetup();
    const old = client('old');
    const capable = client('capable');
    await expect(gateway.handleMeetingJoin(old, { meetingId: 'm1' })).resolves.toEqual({
      success: true,
    });
    await expect(
      gateway.handleMeetingJoin(capable, {
        meetingId: 'm1',
        capabilities: ['transcript-interim'],
        appVersion: '3.4.0',
        somethingNew: true,
      }),
    ).resolves.toEqual({ success: true });
    expect(capable.data.appVersion).toBe('3.4.0');

    const lines = [
      line('l1', 'hi', false),
      line('l1', 'hi there.', true),
      line('l2', 'uh', false),
      line('l2', '', true),
    ];
    lines.forEach(send);

    expect(old.received).toEqual([lines[1]]);
    expect(capable.received).toEqual(lines);
  });

  it('still joins a client whose optional metadata is malformed', async () => {
    const { gateway, client } = roomsSetup();
    const socket = client('odd');
    await expect(
      gateway.handleMeetingJoin(socket, {
        meetingId: 'm1',
        capabilities: Array.from({ length: 100 }, () => 'transcript-interim'),
        appVersion: 'x'.repeat(1_000),
      }),
    ).resolves.toEqual({ success: true });
    expect([...socket.rooms]).toEqual(['meeting:m1']);
    expect(socket.data.appVersion).toBeUndefined();
  });

  it('auto-joins a capable client to the interim room on its first audio chunk', async () => {
    const { gateway, client } = roomsSetup();
    const socket = client('capable');
    socket.data.transcriptInterim = true;
    gateway.wsService.emitAudioChunkReceived = jest.fn();
    await expect(
      gateway.handleAudioChunk(socket, {
        meetingId: 'm1',
        sequenceNumber: 0,
        source: 'system',
        timestamp: Date.now(),
        duration: 0.5,
        samples: 8000,
        data: 'AAAA',
      }),
    ).resolves.toEqual({ success: true });
    expect([...socket.rooms].sort()).toEqual(['meeting:m1', 'meeting:m1:interim']);
  });
});
