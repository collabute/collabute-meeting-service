import { detectBlockerSignal } from './meeting-signal-detection';

describe('meeting-signal-detection', () => {
  describe('detectBlockerSignal', () => {
    it('returns null when blocker language is absent', () => {
      expect(
        detectBlockerSignal({
          summary: 'We reviewed the roadmap and agreed on next steps.',
        }),
      ).toBeNull();
    });

    it('detects high-severity blocker language', () => {
      const result = detectBlockerSignal({
        summary:
          'Release is blocked and stuck. We cannot ship because the deploy is waiting on a critical dependency. This is urgent and critical for the deadline.',
        actionItems: ['Escalate the blocker with leadership today'],
      });

      expect(result).toEqual({ severity: 'high' });
    });
  });
});
