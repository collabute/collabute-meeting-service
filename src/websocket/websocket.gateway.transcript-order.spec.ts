import { AppWebSocketGateway } from './websocket.gateway';

/* eslint-disable @typescript-eslint/no-explicit-any */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  let registered: ((payload: any) => void) | undefined;
  const emitted: Array<{ text: string; isFinal: boolean }> = [];
  const checks: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const gateway = Object.create(AppWebSocketGateway.prototype) as any;
  gateway.realtimeTranscription = {
    hasCallback: () => false,
    registerCallback: (_m: string, cb: (payload: any) => void) => {
      registered = cb;
    },
  };
  gateway.wsService = {
    emitRealtimeTranscript: (_m: string, payload: any) =>
      emitted.push({ text: payload.text, isFinal: payload.isFinal }),
  };
  gateway.ownership = {
    assertLocalFence: jest.fn(
      () => new Promise<void>((resolve, reject) => checks.push({ resolve, reject })),
    ),
  };
  const fence = { provenance: {}, occurrenceId: 'o', meetingId: 'm1', fence: {} };
  gateway.ensureCallbackRegistered('m1', 'org', 1, fence);
  const send = (text: string, isFinal: boolean) =>
    registered!({ id: 'line-1', meetingId: 'm1', text, isFinal, source: 'system', speaker: 'them-0' });
  const settleAll = async () => {
    for (let i = 0; i < 10; i += 1) {
      checks.shift()?.resolve();
      await flush();
    }
  };
  return { send, emitted, gateway, checks, settleAll };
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
