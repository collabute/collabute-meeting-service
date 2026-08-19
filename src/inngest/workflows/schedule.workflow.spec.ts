import { formatScheduleRunImessage } from './schedule.workflow';

describe('formatScheduleRunImessage', () => {
  it('prefixes schedule name and truncates long reports', () => {
    const report = 'x'.repeat(2000);
    const text = formatScheduleRunImessage('Weekly digest', report);

    expect(text.startsWith('📋 Weekly digest\n\n')).toBe(true);
    expect(text.length).toBeLessThanOrEqual('📋 Weekly digest\n\n'.length + 1500);
  });
});
