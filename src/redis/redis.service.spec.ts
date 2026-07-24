const mockQuit = jest.fn();
const mockOn = jest.fn();
const mockGet = jest.fn();
const mockSet = jest.fn();

let mockStatus = 'ready';

jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    status: mockStatus,
    on: mockOn,
    quit: mockQuit,
    get: mockGet,
    set: mockSet,
    setex: jest.fn(),
    del: jest.fn(),
    hset: jest.fn(),
    hget: jest.fn(),
    hgetall: jest.fn(),
    hdel: jest.fn(),
    lpush: jest.fn(),
    lrange: jest.fn(),
    zadd: jest.fn(),
    zrangebyscore: jest.fn(),
    zremrangebyscore: jest.fn(),
    ltrim: jest.fn(),
    llen: jest.fn(),
    expire: jest.fn(),
    ttl: jest.fn(),
    keys: jest.fn(),
    exists: jest.fn(),
    incr: jest.fn(),
    append: jest.fn(),
    hincrby: jest.fn(),
    publish: jest.fn(),
    duplicate: jest.fn(),
  }));
});

const { RedisService } = require('./redis.service') as {
  RedisService: typeof import('./redis.service').RedisService;
};

describe('RedisService', () => {
  beforeEach(() => {
    jest.useRealTimers();
    mockStatus = 'ready';
    mockQuit.mockReset();
    mockOn.mockReset();
    mockGet.mockReset();
    mockSet.mockReset();
  });

  it('reports unavailable until the Redis client is ready', () => {
    mockStatus = 'connecting';
    const service = new RedisService({
      get: jest.fn().mockReturnValue('redis://localhost:6379'),
    } as any);

    expect(service.isAvailable()).toBe(false);
  });

  it('times out slow GET commands instead of hanging forever', async () => {
    jest.useFakeTimers();
    mockGet.mockImplementation(() => new Promise(() => {}));
    const service = new RedisService({
      get: jest.fn().mockReturnValue('redis://localhost:6379'),
    } as any);

    const pending = service.get('chat:history:test');
    jest.advanceTimersByTime(2001);

    await expect(pending).rejects.toThrow('Redis GET chat:history:test timed out after 2000ms');
  });
});
