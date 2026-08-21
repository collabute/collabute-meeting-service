import { formatScheduleRunImessage } from './schedule.workflow';

describe('formatScheduleRunImessage', () => {
  it('prefixes schedule name and truncates long reports', () => {
    const report = 'x'.repeat(2000);
    const text = formatScheduleRunImessage('Weekly digest', report);

    expect(text.startsWith('📋 Weekly digest\n\n')).toBe(true);
    expect(text.length).toBeLessThanOrEqual('📋 Weekly digest\n\n'.length + 1500);
  });
});

describe('schedule email delivery gating', () => {
  function shouldDeliverEmail(delivery: unknown): boolean {
    if (!delivery || typeof delivery !== 'object') return false;
    return (delivery as { email?: boolean }).email === true;
  }

  it('sends when delivery.email is true', () => {
    expect(shouldDeliverEmail({ email: true })).toBe(true);
    expect(shouldDeliverEmail({ inbox: true, email: true })).toBe(true);
  });

  it('skips when delivery.email is missing or false', () => {
    expect(shouldDeliverEmail({ inbox: true })).toBe(false);
    expect(shouldDeliverEmail({ email: false })).toBe(false);
    expect(shouldDeliverEmail(null)).toBe(false);
    expect(shouldDeliverEmail(undefined)).toBe(false);
  });
});
