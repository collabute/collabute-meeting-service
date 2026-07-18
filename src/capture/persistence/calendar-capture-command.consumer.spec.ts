jest.mock('./capture-command.repository', () => ({
  CaptureCommandRepository: class CaptureCommandRepository {},
}));

import { CalendarCaptureCommandConsumer } from './calendar-capture-command.consumer';

describe('CalendarCaptureCommandConsumer', () => {
  const claim = {
    commandId: 'command-1',
    organizationId: 'org-1',
    calendarEventId: 'event-1',
    materialChangeVersion: 3,
    leaseGeneration: 2,
    sessionId: null,
    actorUserId: null,
    type: 'CANCEL' as const,
    targetKind: 'CALENDAR' as const,
    idempotencyKey: 'calendar-cancel-fixture',
    requestPayload: { materialChangeVersion: 3, reasonCode: 'SCHEDULE_CHANGED' },
  };

  it('feeds a leased durable cancellation to the scheduler seam after commit', async () => {
    const outbox = {
      claimNext: jest.fn().mockResolvedValue(claim),
      complete: jest.fn().mockResolvedValue(undefined),
      retry: jest.fn().mockResolvedValue(undefined),
    };
    const scheduler = {
      isEnabled: jest.fn().mockReturnValue(true),
      cancelCalendarEvent: jest.fn().mockResolvedValue({ status: 'cancelled' }),
    };
    const consumer = new CalendarCaptureCommandConsumer(outbox as never, scheduler as never);

    await expect(
      consumer.dispatchOne({
        now: new Date('2026-07-11T10:00:00.000Z'),
        leaseDurationMs: 20_000,
      }),
    ).resolves.toBe(true);

    expect(outbox.claimNext).toHaveBeenCalledWith(new Date('2026-07-11T10:00:00.000Z'), 20_000);
    expect(scheduler.cancelCalendarEvent).toHaveBeenCalledWith('org-1', 'event-1', 3);
    expect(outbox.complete).toHaveBeenCalledWith(claim, expect.any(Date));
    expect(outbox.retry).not.toHaveBeenCalled();
  });

  it('leaves provider details out of durable retries when the scheduler seam fails', async () => {
    const outbox = {
      claimNext: jest.fn().mockResolvedValue(claim),
      complete: jest.fn(),
      retry: jest.fn().mockResolvedValue(undefined),
    };
    const scheduler = {
      isEnabled: jest.fn().mockReturnValue(true),
      cancelCalendarEvent: jest.fn().mockRejectedValue(new Error('sensitive vendor response')),
    };
    const consumer = new CalendarCaptureCommandConsumer(outbox as never, scheduler as never);

    await expect(consumer.dispatchOne({ retryDelayMs: 15_000 })).resolves.toBe(true);

    expect(outbox.retry).toHaveBeenCalledWith(claim, expect.any(Date), expect.any(Date));
    expect(JSON.stringify(outbox.retry.mock.calls)).not.toContain('sensitive vendor response');
  });

  it('does nothing when no durable cancellation is ready', async () => {
    const outbox = {
      claimNext: jest.fn().mockResolvedValue(null),
    };
    const scheduler = {
      isEnabled: jest.fn().mockReturnValue(true),
      cancelCalendarEvent: jest.fn(),
    };
    const consumer = new CalendarCaptureCommandConsumer(outbox as never, scheduler as never);

    await expect(consumer.dispatchOne()).resolves.toBe(false);
    expect(scheduler.cancelCalendarEvent).not.toHaveBeenCalled();
  });

  it('does not lease durable commands while capture is disabled', async () => {
    const outbox = { claimNext: jest.fn() };
    const scheduler = { isEnabled: jest.fn().mockReturnValue(false) };
    const consumer = new CalendarCaptureCommandConsumer(outbox as never, scheduler as never);

    await expect(consumer.dispatchReady()).resolves.toBe(0);
    expect(outbox.claimNext).not.toHaveBeenCalled();
  });
});
