import { ClientToolBridge } from './client-tool-bridge.service';
import type { ClientToolCallStreamEvent } from './client-tool.types';

class FakeRedis {
  readonly store = new Map<string, string>();
  readonly lists = new Map<string, string[]>();

  isAvailable = () => true;
  get = async (key: string) => this.store.get(key) ?? null;
  getJSON = async <T>(key: string): Promise<T | null> => {
    const raw = this.store.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  };
  setJSON = async (key: string, value: unknown) => {
    this.store.set(key, JSON.stringify(value));
  };
  setIfNotExists = async (key: string, value: string) => {
    if (this.store.has(key)) return false;
    this.store.set(key, value);
    return true;
  };
  del = async (key: string) => {
    this.store.delete(key);
    this.lists.delete(key);
  };
  lpush = async (key: string, value: string) => {
    const list = this.lists.get(key) ?? [];
    list.unshift(value);
    this.lists.set(key, list);
    return list.length;
  };
  expire = async () => undefined;
  /** Emulates the accept-result Lua script: claim, delete call, push result. */
  evalScript = async (_script: string, keys: string[], args: Array<string | number>) => {
    const [callKey, answeredKey, resultKey] = keys;
    if (!this.store.has(callKey)) return 0;
    if (!(await this.setIfNotExists(answeredKey, String(args[0])))) return -1;
    this.store.delete(callKey);
    await this.lpush(resultKey, String(args[2]));
    return 1;
  };

  /** A dedicated connection whose BLPOP resolves when a value is pushed. */
  createDedicatedConnection = () => {
    const lists = this.lists;
    return {
      status: 'ready',
      on: jest.fn(),
      disconnect: jest.fn(),
      blpop: async (key: string, timeoutSeconds: number) => {
        const deadline = Date.now() + timeoutSeconds * 1000;
        while (Date.now() < deadline) {
          const value = lists.get(key)?.pop();
          if (value) return [key, value];
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return null;
      },
    };
  };
}

describe('ClientToolBridge', () => {
  let redis: FakeRedis;
  let bridge: ClientToolBridge;

  beforeEach(() => {
    redis = new FakeRedis();
    bridge = new ClientToolBridge(redis as never);
  });

  it('emits the call, then returns the result the desktop posts', async () => {
    const emitted: ClientToolCallStreamEvent[] = [];
    const pending = bridge.call({
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'conv-1',
      toolCallId: 'tc-1',
      name: 'browserListTabs',
      arguments: {},
      timeoutMs: 5_000,
      emit: (event) => {
        emitted.push(event);
        void bridge.acceptResult('user-1', {
          callId: event.clientToolCall.callId,
          ok: true,
          result: { tabs: [] },
        });
      },
    });

    await expect(pending).resolves.toEqual({ ok: true, result: { tabs: [] } });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].clientToolCall).toMatchObject({
      toolCallId: 'tc-1',
      name: 'browserListTabs',
      timeoutMs: 5_000,
    });
  });

  it('returns TIMEOUT instead of throwing when nobody answers', async () => {
    const result = await bridge.call({
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'conv-1',
      toolCallId: 'tc-1',
      name: 'browserScroll',
      arguments: { direction: 'down' },
      timeoutMs: 1_000,
      emit: () => undefined,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('rejects results for other users and unknown calls', async () => {
    await redis.setJSON('client-tool:call:call-1', {
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'conv-1',
      name: 'browserRead',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });

    await expect(
      bridge.acceptResult('user-2', { callId: 'call-1', ok: true, result: {} }),
    ).resolves.toBe('not_found');
    await expect(
      bridge.acceptResult('user-1', { callId: 'missing', ok: true, result: {} }),
    ).resolves.toBe('not_found');
  });

  it('accepts a result once and reports later posts as already answered', async () => {
    await redis.setJSON('client-tool:call:call-1', {
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'conv-1',
      name: 'browserRead',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });

    await expect(
      bridge.acceptResult('user-1', { callId: 'call-1', ok: true, result: { markdown: '' } }),
    ).resolves.toBe('accepted');
    await expect(
      bridge.acceptResult('user-1', { callId: 'call-1', ok: true, result: {} }),
    ).resolves.toBe('already_answered');
    expect(redis.lists.get('client-tool:result:call-1')).toHaveLength(1);
  });

  it('returns STOPPED_BY_USER when the request is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const emit = jest.fn();

    const result = await bridge.call({
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'conv-1',
      toolCallId: 'tc-1',
      name: 'browserSnapshot',
      arguments: {},
      timeoutMs: 1_000,
      emit,
      abortSignal: controller.signal,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'STOPPED_BY_USER' } });
    expect(emit).not.toHaveBeenCalled();
  });
});
