import {
  isTransientDatabaseConnectionError,
  retryTransientDatabaseRead,
} from './transient-database-retry';

describe('transient database retry', () => {
  it('finds connection errors nested inside Drizzle and AggregateError causes', () => {
    const error = new Error('Failed query', {
      cause: new AggregateError(
        [Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })],
        'database unavailable',
      ),
    });

    expect(isTransientDatabaseConnectionError(error)).toBe(true);
  });

  it('retries a transient read and returns its eventual result', async () => {
    const operation = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' }))
      .mockResolvedValue('ok');
    const wait = jest.fn().mockResolvedValue(undefined);
    const onRetry = jest.fn();

    await expect(retryTransientDatabaseRead(operation, { wait, onRetry })).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(500);
    expect(onRetry).toHaveBeenCalledWith(expect.any(Error), 2, 500);
  });

  it('does not retry query, permission, or validation failures', async () => {
    const operation = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('denied'), { code: '42501' }));
    const wait = jest.fn().mockResolvedValue(undefined);

    await expect(retryTransientDatabaseRead(operation, { wait })).rejects.toThrow('denied');
    expect(operation).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
