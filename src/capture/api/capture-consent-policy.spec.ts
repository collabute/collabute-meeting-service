import { isCaptureConsentPolicyCurrent } from './capture-consent-policy';

describe('capture consent policy compatibility', () => {
  it('requires every enabled policy to have a consent version', () => {
    expect(
      isCaptureConsentPolicyCurrent({
        surface: 'BROWSER_EXTENSION',
        policyConsentVersion: null,
        disclosureVersion: 'browser-v2',
      }),
    ).toBe(false);
  });

  it('requires web and desktop disclosures to match the policy disclosure', () => {
    expect(
      isCaptureConsentPolicyCurrent({
        surface: 'WEB',
        policyConsentVersion: 'web-v1',
        disclosureVersion: 'web-v2',
      }),
    ).toBe(false);
    expect(
      isCaptureConsentPolicyCurrent({
        surface: 'DESKTOP',
        policyConsentVersion: 'desktop-v2',
        disclosureVersion: 'desktop-v2',
      }),
    ).toBe(true);
  });

  it('accepts a current installation-bound browser disclosure independently of the web policy version', () => {
    expect(
      isCaptureConsentPolicyCurrent({
        surface: 'BROWSER_EXTENSION',
        policyConsentVersion: 'web-v1',
        disclosureVersion: 'browser-v2',
      }),
    ).toBe(true);
  });
});
