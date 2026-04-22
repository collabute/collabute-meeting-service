import {
  getInstantCasualResponse,
  isShortAcknowledgmentMessage,
  shouldUseCasualRouting,
} from './casual-guard';

describe('shouldUseCasualRouting', () => {
  it('allows casual routing only when history is empty', () => {
    expect(shouldUseCasualRouting(true, 0)).toBe(true);
    expect(shouldUseCasualRouting(true, 1)).toBe(false);
  });

  it('blocks casual routing when not casual', () => {
    expect(shouldUseCasualRouting(false, 0)).toBe(false);
    expect(shouldUseCasualRouting(false, 5)).toBe(false);
  });
});

describe('getInstantCasualResponse', () => {
  it('returns an instant greeting response for obvious casual greetings', () => {
    expect(getInstantCasualResponse("hey what's up?", 'Behrooz Evans')).toBe(
      "Hey Behrooz! I'm here and ready to help. What's on your mind?",
    );
  });

  it('returns an instant thanks response', () => {
    expect(getInstantCasualResponse('thanks', 'Behrooz Evans')).toBe(
      'Anytime, Behrooz. Let me know what you want to tackle next.',
    );
  });

  it('returns null for non-casual work requests', () => {
    expect(getInstantCasualResponse('show me my recent meetings', 'Behrooz Evans')).toBeNull();
  });

  it('does not treat greeting-prefixed work requests as casual', () => {
    expect(getInstantCasualResponse('hey whats my upcoming meetings', 'Behrooz Evans')).toBeNull();
  });
});

describe('isShortAcknowledgmentMessage', () => {
  it('matches short acknowledgments even in follow-up turns', () => {
    expect(isShortAcknowledgmentMessage('thanks')).toBe(true);
    expect(isShortAcknowledgmentMessage('ok')).toBe(true);
    expect(isShortAcknowledgmentMessage('hey whats my upcoming meetings')).toBe(false);
  });
});
