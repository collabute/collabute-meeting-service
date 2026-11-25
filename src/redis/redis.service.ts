import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis, { type RedisOptions } from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis | null;
  private readonly commandTimeoutMs = 2000;

  constructor(private readonly configService: ConfigService) {
    const redisUrl = this.configService.get<string>('REDIS_URL');

    if (!redisUrl) {
      this.logger.warn('REDIS_URL not configured - Redis features disabled');
      this.client = null;
      return;
    }

    this.client = new Redis(redisUrl, {
      lazyConnect: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 3,
    });

    this.client.on('connect', () => {
      this.logger.log('Redis connected');
    });

    this.client.on('error', (error) => {
      this.logger.error('Redis connection error', error);
    });
  }

  isAvailable(): boolean {
    return this.client !== null && this.client.status === 'ready';
  }

  private ensureClient(): Redis {
    if (!this.client) {
      throw new Error('Redis is not configured');
    }
    return this.client;
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) {
      return;
    }
    // quit() throws synchronously when the stream isn't writable (we run with
    // enableOfflineQueue:false). Only quit() a ready connection; otherwise force
    // a disconnect. Swallow any shutdown error so one-shot processes (e.g. the
    // cron runner) exit cleanly instead of crashing after their work is done.
    try {
      if (this.client.status === 'ready') {
        await this.client.quit();
      } else {
        this.client.disconnect();
      }
    } catch (error) {
      this.logger.warn(
        `Redis shutdown error (ignored): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async withTimeout<T>(operation: string, promise: Promise<T>): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error(`Redis ${operation} timed out after ${this.commandTimeoutMs}ms`));
      }, this.commandTimeoutMs);
    });

    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    const client = this.ensureClient();
    if (ttl) {
      await this.withTimeout(`SETEX ${key}`, client.setex(key, ttl, value));
    } else {
      await this.withTimeout(`SET ${key}`, client.set(key, value));
    }
  }

  async get(key: string): Promise<string | null> {
    return this.withTimeout(`GET ${key}`, this.ensureClient().get(key));
  }

  /** Atomic SET NX EX — returns true if the key was set (i.e. it did not exist). */
  async setIfNotExists(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const result = await this.withTimeout(
      `SET ${key} NX`,
      this.ensureClient().set(key, value, 'EX', ttlSeconds, 'NX'),
    );
    return result === 'OK';
  }

  async del(key: string): Promise<void> {
    await this.withTimeout(`DEL ${key}`, this.ensureClient().del(key));
  }

  /** Atomically deletes a key only when it is still owned by the expected value. */
  async deleteIfValue(key: string, expectedValue: string): Promise<boolean> {
    const result = await this.withTimeout(
      `COMPARE-AND-DEL ${key}`,
      this.ensureClient().eval(
        `
          if redis.call("GET", KEYS[1]) == ARGV[1] then
            return redis.call("DEL", KEYS[1])
          end
          return 0
        `,
        1,
        key,
        expectedValue,
      ),
    );
    return result === 1;
  }

  async deleteKeysIfStringValue(
    key: string,
    expectedValue: string,
    keysToDelete: readonly string[],
  ): Promise<boolean> {
    const keys = Array.from(new Set([key, ...keysToDelete]));
    const result = await this.withTimeout(
      `COMPARE-AND-DEL ${key}`,
      this.ensureClient().eval(
        `
          if redis.call("GET", KEYS[1]) ~= ARGV[1] then
            return 0
          end
          return redis.call("DEL", unpack(KEYS))
        `,
        keys.length,
        ...keys,
        expectedValue,
      ),
    );
    return typeof result === 'number' && result > 0;
  }

  /** Runs a Lua script atomically. Keep scripts small: they block Redis while running. */
  async evalScript(
    script: string,
    keys: readonly string[],
    args: ReadonlyArray<string | number>,
  ): Promise<unknown> {
    return this.withTimeout(
      `EVAL ${keys[0] ?? ''}`,
      this.ensureClient().eval(script, keys.length, ...keys, ...args),
    );
  }

  async hset(key: string, field: string, value: string): Promise<void> {
    await this.withTimeout(`HSET ${key}`, this.ensureClient().hset(key, field, value));
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.withTimeout(`HGET ${key}`, this.ensureClient().hget(key, field));
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.withTimeout(`HGETALL ${key}`, this.ensureClient().hgetall(key));
  }

  async hdel(key: string, field: string): Promise<void> {
    await this.withTimeout(`HDEL ${key}`, this.ensureClient().hdel(key, field));
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    return this.withTimeout(`LPUSH ${key}`, this.ensureClient().lpush(key, ...values));
  }

  async rpush(key: string, ...values: string[]): Promise<number> {
    return this.withTimeout(`RPUSH ${key}`, this.ensureClient().rpush(key, ...values));
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.withTimeout(`LRANGE ${key}`, this.ensureClient().lrange(key, start, stop));
  }

  async zadd(key: string, score: number, member: string): Promise<void> {
    await this.withTimeout(`ZADD ${key}`, this.ensureClient().zadd(key, score, member));
  }

  async zaddMany(
    key: string,
    entries: ReadonlyArray<[score: number, member: string]>,
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.withTimeout(
      `ZADD ${key}`,
      this.ensureClient().zadd(key, ...entries.flatMap(([score, member]) => [score, member])),
    );
  }

  async zrangeByScore(key: string, min: number | string, max: number | string): Promise<string[]> {
    return this.withTimeout(
      `ZRANGEBYSCORE ${key}`,
      this.ensureClient().zrangebyscore(key, min, max),
    );
  }

  async zremRangeByScore(key: string, min: number | string, max: number | string): Promise<void> {
    await this.withTimeout(
      `ZREMRANGEBYSCORE ${key}`,
      this.ensureClient().zremrangebyscore(key, min, max),
    );
  }

  async zremRangeByRank(key: string, start: number, stop: number): Promise<void> {
    await this.withTimeout(
      `ZREMRANGEBYRANK ${key}`,
      this.ensureClient().zremrangebyrank(key, start, stop),
    );
  }

  async ltrim(key: string, start: number, stop: number): Promise<void> {
    await this.withTimeout(`LTRIM ${key}`, this.ensureClient().ltrim(key, start, stop));
  }

  async llen(key: string): Promise<number> {
    return this.withTimeout(`LLEN ${key}`, this.ensureClient().llen(key));
  }

  async expire(key: string, seconds: number): Promise<void> {
    await this.withTimeout(`EXPIRE ${key}`, this.ensureClient().expire(key, seconds));
  }

  /** Returns TTL in seconds. -1 = no expiry, -2 = key does not exist. */
  async ttl(key: string): Promise<number> {
    return this.withTimeout(`TTL ${key}`, this.ensureClient().ttl(key));
  }

  async keys(pattern: string): Promise<string[]> {
    return this.withTimeout(`KEYS ${pattern}`, this.ensureClient().keys(pattern));
  }

  async exists(key: string): Promise<boolean> {
    const result = await this.withTimeout(`EXISTS ${key}`, this.ensureClient().exists(key));
    return result === 1;
  }

  async incr(key: string): Promise<number> {
    return this.withTimeout(`INCR ${key}`, this.ensureClient().incr(key));
  }

  async decr(key: string): Promise<number> {
    return this.withTimeout(`DECR ${key}`, this.ensureClient().decr(key));
  }

  async append(key: string, value: string): Promise<number> {
    return this.withTimeout(`APPEND ${key}`, this.ensureClient().append(key, value));
  }

  async hincrby(key: string, field: string, increment: number): Promise<number> {
    return this.withTimeout(`HINCRBY ${key}`, this.ensureClient().hincrby(key, field, increment));
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.withTimeout(`PUBLISH ${channel}`, this.ensureClient().publish(channel, message));
  }

  async subscribe(channel: string, callback: (message: string) => void): Promise<void> {
    const subscriber = this.ensureClient().duplicate();
    await subscriber.subscribe(channel);
    subscriber.on('message', (_, message) => {
      callback(message);
    });
  }

  /**
   * A separate connection for blocking commands (BLPOP). Never block the shared
   * client. Returns null when Redis is not configured; the caller owns the
   * connection and must quit or disconnect it.
   */
  createDedicatedConnection(
    connectionName: string,
    { maxRetriesPerRequest = 1 }: Pick<RedisOptions, 'maxRetriesPerRequest'> = {},
  ): Redis | null {
    if (!this.client) {
      return null;
    }
    // Offline queue on: a fresh duplicate is still connecting when the first
    // command is issued.
    return this.client.duplicate({
      enableOfflineQueue: true,
      maxRetriesPerRequest,
      connectionName,
    });
  }

  async setJSON(key: string, value: unknown, ttl?: number): Promise<void> {
    const json = JSON.stringify(value);
    await this.set(key, json, ttl);
  }

  async getJSON<T>(key: string): Promise<T | null> {
    const json = await this.get(key);
    if (!json) {
      return null;
    }
    try {
      return JSON.parse(json) as T;
    } catch {
      return null;
    }
  }

  async lpushJSON<T>(key: string, ...values: T[]): Promise<number> {
    const jsonValues = values.map((v) => JSON.stringify(v));
    return this.lpush(key, ...jsonValues);
  }

  async lrangeJSON<T>(key: string, start: number, stop: number): Promise<T[]> {
    const jsonStrings = await this.lrange(key, start, stop);
    return jsonStrings.map((json) => JSON.parse(json) as T);
  }
}
