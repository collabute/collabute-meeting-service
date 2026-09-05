import { syncInngestApp, type InngestSyncLogger } from './inngest-sync';

function createLogger(): InngestSyncLogger & { info: jest.Mock; warn: jest.Mock } {
  return { info: jest.fn(), warn: jest.fn() };
}

function createResponse(status: number, body: string): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => body } as Response;
}

const cloudEnv = {
  INNGEST_SIGNING_KEY: 'signkey-prod-abc',
  INNGEST_SERVE_HOST: 'https://meeting.example.com',
};
const servePath = '/api/inngest';

describe('syncInngestApp', () => {
  it('skips without touching the network when cloud config is missing', async () => {
    const fetchImpl = jest.fn();
    const logger = createLogger();

    const synced = await syncInngestApp({
      port: 3001,
      servePath,
      env: { INNGEST_SIGNING_KEY: 'signkey-prod-abc' },
      logger,
      fetchImpl,
    });

    expect(synced).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Skipping'));
  });

  it('PUTs the local serve endpoint and reports success', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(createResponse(200, '{"modified":true}'));
    const logger = createLogger();

    const synced = await syncInngestApp({
      port: 3001,
      servePath,
      env: cloudEnv,
      logger,
      fetchImpl,
    });

    expect(synced).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:3001/api/inngest', {
      method: 'PUT',
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('https://meeting.example.com'),
    );
  });

  it('retries transient failures and gives up after the configured attempts', async () => {
    const fetchImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(createResponse(500, 'Failed to register'))
      .mockResolvedValueOnce(createResponse(500, 'Failed to register'));
    const logger = createLogger();

    const synced = await syncInngestApp({
      port: 3001,
      servePath,
      env: cloudEnv,
      logger,
      fetchImpl,
      attempts: 3,
      retryDelayMs: 0,
    });

    expect(synced).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('stale'));
  });

  it('stops retrying once a sync succeeds', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(createResponse(500, 'Failed to register'))
      .mockResolvedValueOnce(createResponse(200, 'ok'));
    const logger = createLogger();

    const synced = await syncInngestApp({
      port: 3001,
      servePath,
      env: cloudEnv,
      logger,
      fetchImpl,
      retryDelayMs: 0,
    });

    expect(synced).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
