import { resolveRetryScheduledJoinAt } from './capture-retry';

describe('resolveRetryScheduledJoinAt', () => {
  const scheduled = new Date('2026-07-21T13:15:00.000Z');
  const requested = new Date('2026-07-21T13:10:30.000Z');

  it('preserves the calendar anchor so an unchanged event cannot cancel a rejoin', () => {
    expect(resolveRetryScheduledJoinAt('calendar-event-1', scheduled, requested)).toEqual(
      scheduled,
    );
  });

  it('runs an ad-hoc retry immediately', () => {
    expect(resolveRetryScheduledJoinAt(null, scheduled, requested)).toEqual(requested);
  });
});
