import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

// Jest runs this service as CommonJS while cuid2 is ESM-only. Production
// bootstrap uses the real package; this tiny deterministic substitute only
// lets the module-graph regression exercise Nest's composition in Jest.
jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'bootstrap-test-id' }));
jest.mock('nanoid', () => ({ nanoid: () => 'bootstrap-test-id' }));

type BootstrapEnvironmentKey =
  | 'NODE_ENV'
  | 'DATABASE_URL'
  | 'REDIS_URL'
  | 'MEETING_CAPTURE_ENABLED'
  | 'CAPTURE_OWNERSHIP_ENABLED'
  | 'CAPTURE_BOT_EXECUTION_ENABLED';

const bootstrapEnvironment: Record<BootstrapEnvironmentKey, string> = {
  NODE_ENV: 'test',
  // A Pool is lazy: this validates the module graph without calling a real
  // database. It also makes the regression independent of a developer .env.
  DATABASE_URL: 'postgresql://bootstrap:bootstrap@127.0.0.1:5432/bootstrap',
  REDIS_URL: '',
  MEETING_CAPTURE_ENABLED: 'false',
  CAPTURE_OWNERSHIP_ENABLED: 'false',
  CAPTURE_BOT_EXECUTION_ENABLED: 'false',
};

const previousEnvironment = new Map<BootstrapEnvironmentKey, string | undefined>();
let poolEndSpy: jest.SpyInstance;

beforeAll(async () => {
  for (const [key, value] of Object.entries(bootstrapEnvironment) as Array<
    [BootstrapEnvironmentKey, string]
  >) {
    previousEnvironment.set(key, process.env[key]);
    process.env[key] = value;
  }

  // Both composition checks run in one Jest process, unlike production's two
  // processes (HTTP service and cron runner). The production Pool is process-global, so only suppress its
  // duplicate teardown while still constructing every real application module.
  const { pool } = await import('./database/pool');
  poolEndSpy = jest.spyOn(pool, 'end').mockImplementation(async () => {});
});

afterAll(() => {
  poolEndSpy.mockRestore();
  for (const [key, value] of previousEnvironment) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

async function loadAppModule() {
  // Keep AppModule dynamic: its configuration loads from process.env at module
  // evaluation time, after the deterministic bootstrap environment is applied.
  return (await import('./app.module')).AppModule;
}

describe('application bootstrap module graph', () => {
  it('boots the same standalone application context used by the cron runner', async () => {
    const app = await NestFactory.createApplicationContext(await loadAppModule(), {
      logger: false,
    });

    try {
      expect(app).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('gives ChatService the inbox client and desktop push that notifyUser needs', async () => {
    const app = await NestFactory.createApplicationContext(await loadAppModule(), {
      logger: false,
    });

    try {
      const { ChatService } = await import('./chat/chat.service');
      const chat = app.get(ChatService) as unknown as { inboxClient?: unknown; websocket?: unknown };
      expect(chat.inboxClient).toBeDefined();
      expect(chat.websocket).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('boots and initializes the HTTP application composition', async () => {
    const app = await NestFactory.create<NestExpressApplication>(await loadAppModule(), {
      logger: false,
    });

    try {
      await app.init();
      expect(app.getHttpAdapter().getInstance()).toBeDefined();
    } finally {
      await app.close();
    }
  });
});
