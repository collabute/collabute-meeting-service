import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis | null;

  constructor(private readonly configService: ConfigService) {
    const redisUrl = this.configService.get<string>('REDIS_URL');

    if (!redisUrl) {
      this.logger.warn('REDIS_URL not configured - Redis features disabled');
      this.client = null;
      return;
    }

    this.client = new Redis(redisUrl, {
      lazyConnect: false,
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
    return this.client !== null;
  }

  private ensureClient(): Redis {
    if (!this.client) {
      throw new Error('Redis is not configured');
    }
    return this.client;
  }

  onModuleDestroy(): void {
    if (this.client) {
      void this.client.quit();
    }
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    const client = this.ensureClient();
    if (ttl) {
      await client.setex(key, ttl, value);
    } else {
      await client.set(key, value);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.ensureClient().get(key);
  }

  async del(key: string): Promise<void> {
    await this.ensureClient().del(key);
  }

  async hset(key: string, field: string, value: string): Promise<void> {
    await this.ensureClient().hset(key, field, value);
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.ensureClient().hget(key, field);
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.ensureClient().hgetall(key);
  }

  async hdel(key: string, field: string): Promise<void> {
    await this.ensureClient().hdel(key, field);
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    return this.ensureClient().lpush(key, ...values);
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.ensureClient().lrange(key, start, stop);
  }

  async ltrim(key: string, start: number, stop: number): Promise<void> {
    await this.ensureClient().ltrim(key, start, stop);
  }

  async llen(key: string): Promise<number> {
    return this.ensureClient().llen(key);
  }

  async expire(key: string, seconds: number): Promise<void> {
    await this.ensureClient().expire(key, seconds);
  }

  /** Returns TTL in seconds. -1 = no expiry, -2 = key does not exist. */
  async ttl(key: string): Promise<number> {
    return this.ensureClient().ttl(key);
  }

  async keys(pattern: string): Promise<string[]> {
    return this.ensureClient().keys(pattern);
  }

  async exists(key: string): Promise<boolean> {
    const result = await this.ensureClient().exists(key);
    return result === 1;
  }

  async incr(key: string): Promise<number> {
    return this.ensureClient().incr(key);
  }

  async append(key: string, value: string): Promise<number> {
    return this.ensureClient().append(key, value);
  }

  async hincrby(
    key: string,
    field: string,
    increment: number,
  ): Promise<number> {
    return this.ensureClient().hincrby(key, field, increment);
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.ensureClient().publish(channel, message);
  }

  async subscribe(
    channel: string,
    callback: (message: string) => void,
  ): Promise<void> {
    const subscriber = this.ensureClient().duplicate();
    await subscriber.subscribe(channel);
    subscriber.on('message', (_, message) => {
      callback(message);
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
