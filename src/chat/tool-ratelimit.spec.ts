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
});
