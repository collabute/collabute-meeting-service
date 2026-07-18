import type {
  CaptureModeControlsContract,
  CaptureOwnerMode,
  CaptureOwnershipState,
  CapturePreferredMode,
  CaptureSurface,
} from '../../database/schema/meeting-capture.contracts';

export interface TrustedCaptureProvenance {
  readonly trusted: true;
  readonly organizationId: string;
  readonly userId: string;
  readonly membershipId: string;
  /** Gateway-owned client-session row, never supplied by the browser payload. */
  readonly clientSessionId: string;
  readonly provenanceVersion: number;
  readonly provenanceExpiresAt: Date;
  readonly surface: Exclude<CaptureSurface, 'LEGACY'>;
  readonly installationIdSha256: string | null;
  readonly requestId: string | null;
}

export interface LocalCaptureFence {
  ownershipId: string;
  generation: number;
  leaseToken: string;
}

export interface CaptureOccurrenceRequest {
  organizationId: string;
  meetingUrl: string;
  scheduledAnchor: Date;
  calendarEventId?: string;
  desiredMode: CapturePreferredMode;
  decisionSource: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
  preferenceVersion?: number | null;
  policyVersion?: number | null;
  createdByUserId?: string | null;
}

export interface CaptureOwnershipClaim {
  ownershipId: string;
  organizationId: string;
  occurrenceId: string;
  canonicalTargetSha256: string;
  state: CaptureOwnershipState;
  ownerMode: CaptureOwnerMode;
  ownerSurface: CaptureSurface;
  generation: number;
  leaseExpiresAt: Date;
  leaseToken: string;
}

export interface CaptureOwnershipFence {
  organizationId: string;
  occurrenceId: string;
  ownerMode: CaptureOwnerMode;
  generation: number;
  botSessionId?: string;
  localMeetingId?: string;
}

export interface CaptureOwnershipDecision {
  occurrenceId: string;
  mode: CapturePreferredMode;
  enforced: boolean;
  providerAllowed: boolean;
  decisionSource: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
  controls: CaptureModeControlsContract;
}

export type OwnershipAuditAction =
  | 'CLAIMED'
  | 'ACTIVATED'
  | 'RELEASE_REQUESTED'
  | 'RELEASED'
  | 'EXPIRED'
  | 'TAKEOVER'
  | 'CONFLICT_REJECTED'
  | 'COMPLETED'
  | 'CANCELLED';

export type OwnershipAuditReason =
  | 'SURFACE_DEFAULT'
  | 'USER_PREFERENCE'
  | 'OCCURRENCE_OVERRIDE'
  | 'ORGANIZATION_POLICY'
  | 'LEGACY_COMPATIBILITY'
  | 'USER_REQUESTED'
  | 'LEASE_EXPIRED'
  | 'PROVIDER_FAILED'
  | 'STALE_GENERATION'
  | 'OWNER_CONFLICT'
  | 'MEETING_ENDED'
  | 'ROLLOUT_DISABLED';

export interface BotOwnershipMetadata {
  ownershipOccurrenceId: string;
  ownershipGeneration: string;
  ownershipMode: 'BOT';
}
