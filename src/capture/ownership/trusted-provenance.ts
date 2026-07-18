import type { TrustedCaptureProvenance } from './ownership.types';

/** Constructed only after RequestUser/signed-context verification. */
export function assertTrustedBotProvenance(
  value: TrustedCaptureProvenance,
): TrustedCaptureProvenance {
  if (
    value?.trusted !== true ||
    !value.organizationId?.trim() ||
    !value.userId?.trim() ||
    !value.membershipId?.trim() ||
    !value.clientSessionId?.trim() ||
    !Number.isSafeInteger(value.provenanceVersion) ||
    value.provenanceVersion < 1 ||
    !(value.provenanceExpiresAt instanceof Date) ||
    !Number.isFinite(value.provenanceExpiresAt.getTime()) ||
    value.provenanceExpiresAt.getTime() <= Date.now() ||
    value.surface === ('LEGACY' as never) ||
    !['WEB', 'DESKTOP', 'BROWSER_EXTENSION', 'AUTOMATION'].includes(value.surface)
  ) {
    throw new Error('Trusted bot capture provenance is required');
  }
  if (value.installationIdSha256 !== null && !/^[0-9a-f]{64}$/.test(value.installationIdSha256)) {
    throw new Error('Trusted capture installation identity is invalid');
  }
  return value;
}
