import { CaptureDispatchWorker } from './capture-dispatch.worker';

describe('CaptureDispatchWorker', () => {
  it('is inert while capture is disabled', async () => {
    const scheduler = { isEnabled: jest.fn().mockReturnValue(false), dispatchDue: jest.fn() };
    const lock = { withLock: jest.fn() };
    const worker = new CaptureDispatchWorker(scheduler as never, lock as never);

    await expect(worker.dispatchReady()).resolves.toBe(0);
    expect(lock.withLock).not.toHaveBeenCalled();
    expect(scheduler.dispatchDue).not.toHaveBeenCalled();
  });

  it('runs one bounded dispatch pass under the distributed lock', async () => {
    const scheduler = {
      isEnabled: jest.fn().mockReturnValue(true),
      dispatchDue: jest.fn().mockResolvedValue(2),
    };
    const lock = {
      withLock: jest.fn(async (_name: string, _ttl: number, task: () => Promise<void>) => task()),
    };
    const worker = new CaptureDispatchWorker(scheduler as never, lock as never);

    await expect(worker.dispatchReady()).resolves.toBe(2);
    expect(lock.withLock).toHaveBeenCalledWith(
      'meeting-capture-session-dispatch',
      4,
      expect.any(Function),
    );
    expect(scheduler.dispatchDue).toHaveBeenCalledWith(100);
  });

  it('skips work when another replica owns the lock', async () => {
    const scheduler = {
      isEnabled: jest.fn().mockReturnValue(true),
      dispatchDue: jest.fn(),
    };
    const lock = { withLock: jest.fn().mockResolvedValue(undefined) };
    const worker = new CaptureDispatchWorker(scheduler as never, lock as never);

    await expect(worker.dispatchReady()).resolves.toBe(0);
    expect(scheduler.dispatchDue).not.toHaveBeenCalled();
  });
});
