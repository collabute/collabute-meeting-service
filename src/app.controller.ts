import { Controller, Get, Logger } from '@nestjs/common';
import { Public } from './common';
import { DrizzleService } from './database/drizzle.service';
import { sql } from 'drizzle-orm';

@Controller()
export class AppController {
  private readonly logger = new Logger(AppController.name);

  constructor(private readonly drizzle: DrizzleService) {}

  @Get('health')
  @Public()
  health() {
    return { status: 'ok', service: 'meeting-service' };
  }

  @Get('healthz')
  @Public()
  healthz() {
    return { status: 'ok', service: 'meeting-service' };
  }

  @Get('health/db')
  @Public()
  async healthDb() {
    const timestamp = new Date().toISOString();

    try {
      // Test database connectivity with a simple query
      await this.drizzle.db.execute(sql`SELECT 1`);

      this.logger.log('Database health check: healthy');

      return {
        status: 'ok',
        service: 'meeting-service',
        database: 'healthy',
        timestamp,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      this.logger.error('Database health check failed:', errorMessage);

      return {
        status: 'error',
        service: 'meeting-service',
        database: 'unhealthy',
        timestamp,
        error: errorMessage,
      };
    }
  }
}
