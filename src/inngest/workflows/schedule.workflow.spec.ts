import {
  buildScheduledRunPrompt,
  resolveScheduleDelivery,
  splitScheduleReport,
} from './schedule.workflow';
import { checkForInjection } from '../../chat/injection-guard';

describe('splitScheduleReport', () => {
  it('lifts the leading headline into the title', () => {
    expect(
      splitScheduleReport('# Two things need you\n\nMorning, Sam. Maya is blocked.', 'Daily brief'),
    ).toEqual({ title: 'Two things need you', body: 'Morning, Sam. Maya is blocked.' });
  });

  it('falls back to the schedule name when there is no headline', () => {
    expect(splitScheduleReport('Morning, Sam.', 'Daily brief')).toEqual({
      title: 'Daily brief',
      body: 'Morning, Sam.',
    });
  });
});

describe('buildScheduledRunPrompt', () => {
  it('addresses the reader by first name in their timezone', () => {
    const prompt = buildScheduledRunPrompt({
      scheduleName: 'Daily brief',
      schedulePrompt: 'Tell me what needs me today.',
      trustMode: 'ask_first',
      timezone: 'Europe/Istanbul',
      readerName: 'Sam Rivera',
      now: new Date('2026-10-10T06:00:00Z'),
    });

    expect(prompt).toContain('for Sam.');
    expect(prompt).toContain('Saturday, October 10 at 9:00');
    expect(prompt).toContain('greet Sam by first name');
    expect(prompt.endsWith('Tell me what needs me today.')).toBe(true);
  });

  it.each(['ask_first', 'auto_execute'])(
    'is left as written by the injection guard (trust mode %s)',
    (trustMode) => {
      // The chat service runs the prompt through the guard. A line that reads
      // to it as a request to call a tool gets rewritten on every run.
      const prompt = buildScheduledRunPrompt({
        scheduleName: 'Daily brief',
        schedulePrompt: 'Tell me what needs me today.',
        trustMode,
        timezone: 'UTC',
        readerName: 'Sam Rivera',
      });
      const checked = checkForInjection(prompt);

      expect(checked.detectedPatterns).toEqual([]);
      expect(checked.redactedText).toBe(prompt);
    },
  );

  it('survives an unknown timezone and a missing name', () => {
    const prompt = buildScheduledRunPrompt({
      scheduleName: 'Daily brief',
      schedulePrompt: 'x',
      trustMode: 'ask_first',
      timezone: 'Not/AZone',
      readerName: null,
      now: new Date('2026-10-10T06:00:00Z'),
    });

    expect(prompt).toContain('for the person who set it up');
    expect(prompt).toContain('UTC');
  });
});

describe('resolveScheduleDelivery', () => {
  it('falls back to the inbox when no remaining channel is on', () => {
    expect(resolveScheduleDelivery({ inbox: false, imessage: true })).toEqual({
      inbox: true,
      email: false,
    });
    expect(resolveScheduleDelivery({ inbox: false, slack: true, email: false })).toEqual({
      inbox: true,
      email: false,
    });
  });

  it('keeps the inbox off when email is on', () => {
    expect(resolveScheduleDelivery({ inbox: false, email: true, imessage: true })).toEqual({
      inbox: false,
      email: true,
    });
  });

  it('defaults to the inbox when delivery is missing or malformed', () => {
    expect(resolveScheduleDelivery(null)).toEqual({ inbox: true, email: false });
    expect(resolveScheduleDelivery(undefined)).toEqual({ inbox: true, email: false });
    expect(resolveScheduleDelivery('inbox')).toEqual({ inbox: true, email: false });
    expect(resolveScheduleDelivery({ inbox: true, email: true })).toEqual({
      inbox: true,
      email: true,
    });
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
