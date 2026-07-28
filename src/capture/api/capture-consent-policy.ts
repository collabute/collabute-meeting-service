export type ConsentBoundCaptureSurface = 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';

/**
 * A capture policy must have been enabled with consent. WEB and DESKTOP
 * receipts are expected to match that policy disclosure directly. Browser
 * companion receipts are installation-bound and use the browser disclosure,
 * so their version is intentionally independent from the shared policy.
 */
export function isCaptureConsentPolicyCurrent(input: {
  surface: ConsentBoundCaptureSurface;
  policyConsentVersion: string | null;
  disclosureVersion: string;
}): boolean {
  if (!input.policyConsentVersion) return false;
  return (
    input.surface === 'BROWSER_EXTENSION' || input.policyConsentVersion === input.disclosureVersion
  );
}
