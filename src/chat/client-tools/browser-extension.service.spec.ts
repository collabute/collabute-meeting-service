import {
  BrowserExtensionService,
  BROWSER_EXTENSION_CALL_EVENT,
} from "./browser-extension.service";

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
    hgetall: jest.fn(async (key: string) =>
      Object.fromEntries(hashes.get(key) ?? new Map()),
    ),
    expire: jest.fn(async () => undefined),
  };
}

describe("BrowserExtensionService", () => {
  it("picks the newest live socket and skips stale ones", async () => {
    const redis = fakeRedis();
    const service = new BrowserExtensionService(redis as never);
    const now = Date.now();
    await service.markOnline("user-1", "old", "install-a", now - 10_000);
    await service.markOnline("user-1", "new", "install-b", now);
    await redis.hset(
      "browser-ext:sockets:user-1",
      "stale",
      JSON.stringify({
        installationId: "install-c",
        connectedAt: now + 1,
        seenAt: now - 120_000,
      }),
    );

    await expect(service.pickSocket("user-1")).resolves.toBe("new");
    await expect(service.isOnline("user-2")).resolves.toBe(false);
  });

  it("is offline once the socket disconnects", async () => {
    const service = new BrowserExtensionService(fakeRedis() as never);
    await service.markOnline("user-1", "sock", "install-a", Date.now());
    await service.markOffline("user-1", "sock");

    await expect(service.isOnline("user-1")).resolves.toBe(false);
  });

  it("sends a browser call to the picked socket only", async () => {
    const service = new BrowserExtensionService(fakeRedis() as never);
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    service.attach({ to } as never);
    await service.markOnline("user-1", "sock", "install-a", Date.now());
    const call = {
      callId: "c1",
      toolCallId: "t1",
      name: "browserRead" as const,
      arguments: {},
      timeoutMs: 30_000,
    };

    service.emitter("user-1")({
      type: "client_tool_call",
      clientToolCall: call,
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(to).toHaveBeenCalledWith("sock");
    expect(emit).toHaveBeenCalledWith(BROWSER_EXTENSION_CALL_EVENT, call);
  });
});
