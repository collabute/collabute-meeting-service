import { requiresProviderCancellation } from './capture-cancellation';

describe('requiresProviderCancellation', () => {
  it('skips provider cancellation for an attempt that is already done', () => {
    expect(requiresProviderCancellation('provider-attempt', 'DONE')).toBe(false);
  });

  it('keeps provider cancellation for active and locally failed attempts', () => {
    expect(requiresProviderCancellation('provider-attempt', 'RECORDING')).toBe(true);
    expect(requiresProviderCancellation('provider-attempt', 'FAILED')).toBe(true);
  });

  it('does not request provider cancellation without a provider attempt', () => {
    expect(requiresProviderCancellation(null, 'CREATED')).toBe(false);
  });
});
