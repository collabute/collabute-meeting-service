import { checkToolRateLimit } from './tool-ratelimit';

describe('checkToolRateLimit', () => {
  it('allows unconfigured tools', async () => {
    const result = await checkToolRateLimit(
      'getRecentMeetings',
      'user_1',
      {
        isAvailable: () => true,
        incr: async () => 1,
        expire: async () => undefined,
        ttl: async () => 0,
      },
      1_000,
    );

    expect(result).toEqual({ allowed: true });
  });

  it('allows configured tools under the limit and sets expiry on first hit', async () => {
    let expireCalls = 0;
    const result = await checkToolRateLimit(
      'getVercelRuntimeLogs',
      'user_1',
      {
        isAvailable: () => true,
        incr: async () => 1,
        expire: async () => {
          expireCalls += 1;
        },
        ttl: async () => 60,
      },
      10_000,
    );

    expect(result).toEqual({ allowed: true });
    expect(expireCalls).toBe(1);
  });

  it('blocks configured tools over the limit with retryAfter', async () => {
    const result = await checkToolRateLimit(
      'sendSlackMessage',
      'user_1',
      {
        isAvailable: () => true,
        incr: async () => 11,
        expire: async () => undefined,
        ttl: async () => 42,
      },
      10_000,
    );

    expect(result).toEqual({ allowed: false, retryAfterMs: 42_000 });
  });

  it.each([
    ['memory_write', 5],
    ['memory_delete', 3],
  ])('lets %s run %i times a minute per user', async (toolName, maxCalls) => {
    const counts = new Map<string, number>();
    const redis = {
      isAvailable: () => true,
      incr: async (key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      },
      expire: async () => undefined,
      ttl: async () => 30,
    };

    const results = [];
    for (let call = 0; call <= maxCalls; call += 1) {
      results.push(await checkToolRateLimit(toolName, 'user_1', redis, 10_000));
    }

    expect(results.slice(0, maxCalls).every((result) => result.allowed)).toBe(true);
    expect(results[maxCalls]).toEqual({ allowed: false, retryAfterMs: 30_000 });
    // Another user has their own budget.
    await expect(checkToolRateLimit(toolName, 'user_2', redis, 10_000)).resolves.toEqual({
      allowed: true,
    });
  });

  it('allows 10 notifyUser messages per user per hour', async () => {
    let count = 0;
    const redis = {
      isAvailable: () => true,
      incr: async () => {
        count += 1;
        return count;
      },
      expire: jest.fn(async () => undefined),
      ttl: async () => 1_200,
    };

    const results = [];
    for (let i = 0; i < 11; i += 1) {
      results.push(await checkToolRateLimit('notifyUser', 'user_1', redis, 1_000));
    }

    expect(results.slice(0, 10).every((result) => result.allowed)).toBe(true);
    expect(results[10]).toEqual({ allowed: false, retryAfterMs: 1_200_000 });
    expect(redis.expire).toHaveBeenCalledWith(expect.stringContaining('notifyUser:user_1'), 3_600);
  });
});
