import { detectBlockerSignal, detectDecisionRequest } from './meeting-signal-detection';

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

      expect(result?.severity).toBe('high');
      expect(result?.evidenceSnippet.length).toBeGreaterThan(0);
    });
  });

  describe('detectDecisionRequest', () => {
    it('ignores generic product mentions', () => {
      expect(
        detectDecisionRequest({
          summary: 'The product team shared an update on the roadmap.',
          actionItems: ['Review product metrics next week'],
        }),
      ).toBeNull();
    });

    it('detects explicit decision requests', () => {
      const result = detectDecisionRequest({
        actionItems: [
          'We need a decision from the product manager on whether to approve the API sign-off before Friday.',
        ],
      });

      expect(result).toEqual({
        title: 'Decision response needed',
        question:
          'We need a decision from the product manager on whether to approve the API sign-off before Friday.',
      });
    });

    it('detects waiting-for-approval language', () => {
      const result = detectDecisionRequest({
        summary:
          'Engineering is waiting for approval from leadership to proceed with the migration plan this sprint.',
      });

      expect(result?.question).toContain('waiting for approval');
    });
  });
});
