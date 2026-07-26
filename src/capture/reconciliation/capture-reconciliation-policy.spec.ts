import { isReconcilableCaptureSessionStatus } from './capture-reconciliation-policy';

describe('capture reconciliation policy', () => {
  it('recovers a requested session after Recall returned a known bot with an initial unknown state', () => {
    expect(isReconcilableCaptureSessionStatus('REQUESTED')).toBe(true);
  });
});
