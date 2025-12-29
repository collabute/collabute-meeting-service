import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { pool, db, type Database } from './pool';

@Injectable()
export class DrizzleService implements OnModuleDestroy {
  private readonly logger = new Logger(DrizzleService.name);
  public readonly db = db;

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Closing database connection pool');
    await pool.end();
  }
}

export type { Database };
