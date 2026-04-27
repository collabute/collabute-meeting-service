import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../../redis';
import {
  createStoredProductionFailure,
  EVAL_FAILURE_KEY_PREFIX,
  EVAL_FAILURE_LIST_KEY,
  MAX_STORED_EVAL_FAILURES,
  type ProductionFailure,
  type StoredProductionFailure,
} from './feedback-to-test';

@Injectable()
export class EvalFailureService {
  private readonly logger = new Logger(EvalFailureService.name);

  constructor(private readonly redis: RedisService) {}

  async saveFailure(failure: ProductionFailure): Promise<StoredProductionFailure> {
    const record = createStoredProductionFailure(failure);

    if (!this.redis.isAvailable()) {
      this.logger.warn('Redis not available, eval failure was not persisted');
      return record;
    }

    await this.redis.setJSON(`${EVAL_FAILURE_KEY_PREFIX}${record.id}`, record, 30 * 24 * 60 * 60);
    await this.redis.lpush(EVAL_FAILURE_LIST_KEY, record.id);
    await this.redis.ltrim(EVAL_FAILURE_LIST_KEY, 0, MAX_STORED_EVAL_FAILURES - 1);
    return record;
  }

  async listFailures(limit = 50, status: 'open' | 'resolved' | 'all' = 'open'): Promise<StoredProductionFailure[]> {
    if (!this.redis.isAvailable()) {
      return [];
    }

    const ids = await this.redis.lrange(EVAL_FAILURE_LIST_KEY, 0, Math.max(limit * 3, limit) - 1);
    const failures: StoredProductionFailure[] = [];

    for (const id of ids) {
      const record = await this.redis.getJSON<StoredProductionFailure>(`${EVAL_FAILURE_KEY_PREFIX}${id}`);
      if (!record) {
        continue;
      }
      if (status !== 'all' && record.status !== status) {
        continue;
      }
      failures.push(record);
      if (failures.length >= limit) {
        break;
      }
    }

    return failures;
  }

  async resolveFailure(id: string): Promise<StoredProductionFailure | null> {
    if (!this.redis.isAvailable()) {
      return null;
    }

    const key = `${EVAL_FAILURE_KEY_PREFIX}${id}`;
    const record = await this.redis.getJSON<StoredProductionFailure>(key);
    if (!record) {
      return null;
    }

    const updated: StoredProductionFailure = {
      ...record,
      status: 'resolved',
      resolvedAt: new Date().toISOString(),
    };

    await this.redis.setJSON(key, updated, 30 * 24 * 60 * 60);
    return updated;
  }
}
