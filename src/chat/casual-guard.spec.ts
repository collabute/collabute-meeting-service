import { shouldUseCasualRouting } from './casual-guard';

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
