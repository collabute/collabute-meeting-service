import type { RequestUser } from '../../common/decorators/current-user.decorator';
import type { CaptureCommandStatus } from '../../database/schema/meeting-capture.contracts';

export const CaptureApiPermission = {
  VIEW: 'meeting_capture:view',
  USE: 'meeting_capture:use',
  MANAGE: 'meeting_capture:manage',
} as const;

export type CapturePolicyMode =
  | 'DISABLED'
  | 'ASK_EACH'
  | 'HOSTED_ONLY'
  | 'SELECTED'
  | 'ALL_ELIGIBLE';
export type CapturePolicyScope = 'ORGANIZATION' | 'USER';

export interface CapturePolicyView {
  id: string | null;
  scope: CapturePolicyScope;
  mode: CapturePolicyMode;
  botDisplayName: string;
  captureVideo: boolean;
  retentionHours: number;
  joinLeadSeconds: number;
  consentVersion: string | null;
  version: number;
  updatedAt: Date | null;
}

export interface EffectiveCapturePolicy {
  source: 'USER_OVERRIDE' | 'ORGANIZATION_DEFAULT' | 'SYSTEM_DEFAULT';
  effective: CapturePolicyView;
  organizationDefault: CapturePolicyView | null;
  userOverride: CapturePolicyView | null;
}

export interface CaptureCommandAck {
  commandId: string;
  status: CaptureCommandStatus;
  replayed: boolean;
  captureId: string | null;
}

export interface CaptureCommandView {
  commandId: string;
  type: string;
  status: CaptureCommandStatus;
  retryable: boolean;
  createdAt: string;
  updatedAt: string;
  captureId: string | null;
  retryGuidance: 'WAIT' | 'RETRY_LATER' | 'NONE';
}

export interface CaptureApiRepository {
  getEffectivePolicy(organizationId: string, userId: string): Promise<EffectiveCapturePolicy>;
  updatePolicy(input: {
    organizationId: string;
    actorUserId: string;
    scope: CapturePolicyScope;
    expectedVersion: number;
    mode: CapturePolicyMode;
    botDisplayName: string;
    captureVideo: boolean;
    retentionHours: number;
    joinLeadSeconds: number;
    consentVersion: string | null;
  }): Promise<EffectiveCapturePolicy>;
  reserveManual(input: {
    organizationId: string;
    userId: string;
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
    clientSessionId: string;
    idempotencyKey: string;
    meetingUrl: string;
    platform: 'GOOGLE_MEET' | 'ZOOM';
    scheduledJoinAt?: string;
    calendarEventId?: string;
    source?: 'MANUAL' | 'BROWSER';
    policy: CapturePolicyView;
  }): Promise<CaptureCommandAck>;
  failUnstartedReservation(input: {
    organizationId: string;
    sessionId: string;
    failureCode: 'bot_reservation_failed';
  }): Promise<boolean>;
  getActiveDisclosure(
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION',
    now: Date,
  ): Promise<PublicCaptureDisclosure | null>;
  acceptActiveDisclosure(input: {
    organizationId: string;
    userId: string;
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
    clientSessionId: string;
    idempotencyKey: string;
    now: Date;
  }): Promise<PublicCaptureDisclosure>;
  hasCurrentConsent(input: {
    organizationId: string;
    userId: string;
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
    clientSessionId: string;
    now: Date;
  }): Promise<boolean>;
  reserveSessionCommand(input: {
    organizationId: string;
    userId: string;
    canManage: boolean;
    idempotencyKey: string;
    sessionId: string;
    type: 'CANCEL' | 'RETRY' | 'REJOIN';
    reasonCode: 'USER_REQUESTED' | 'PROVIDER_RETRY' | 'RECOVERY';
  }): Promise<CaptureCommandAck>;
  assertBotSessionAction(input: {
    organizationId: string;
    userId: string;
    canManage: boolean;
    sessionId: string;
    type: 'RETRY' | 'REJOIN';
  }): Promise<void>;
  getCommand(organizationId: string, commandId: string): Promise<CaptureCommandView | null>;
  listUpcoming(organizationId: string, userId: string, limit: number): Promise<unknown[]>;
  getCapture(organizationId: string, captureId: string): Promise<unknown | null>;
  getNotes(organizationId: string, captureId: string): Promise<unknown | null>;
}

export interface CaptureEntitlement {
  allowed: boolean;
  reason?: 'FREE_QUOTA_EXCEEDED' | 'TEAMS_PLAN_REQUIRED' | 'BUSINESSES_PLAN_REQUIRED' | 'PAST_DUE';
}

export interface CaptureEntitlementResolver {
  resolve(actor: CaptureActor): Promise<CaptureEntitlement>;
}

export interface CaptureApiConfig {
  enabled: boolean;
}

export function captureApiConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CaptureApiConfig {
  return { enabled: env.MEETING_CAPTURE_ENABLED === 'true' };
}

export type CaptureActor = Pick<
  RequestUser,
  'id' | 'organizationId' | 'role' | 'permissions' | 'captureProvenance' | 'email'
>;

export interface PublicCaptureReadiness {
  trustedSurface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
  rolloutEnabled: boolean;
  permissionGranted: boolean;
  entitlement: 'ALLOWED' | 'PLAN_REQUIRED' | 'UNAVAILABLE';
  /** Manual bot capture never needs calendar credentials; calendar flows stay separately authorized. */
  calendar: 'NOT_REQUIRED_FOR_MANUAL';
  policyMode: CapturePolicyMode;
  consentRequired: boolean;
  disclosure: PublicCaptureDisclosure | null;
  supportedPlatforms: readonly ('GOOGLE_MEET' | 'ZOOM')[];
  actions: readonly ('CREATE_MANUAL' | 'VIEW' | 'CANCEL' | 'RETRY' | 'REJOIN')[];
}

/** Deliberately excludes the disclosure hash and internal publication IDs. */
export interface PublicCaptureDisclosure {
  version: string;
  documentUrl: string;
  expiresAt: string | null;
}

export const CAPTURE_API_REPOSITORY = Symbol('CAPTURE_API_REPOSITORY');
export const CAPTURE_ENTITLEMENT_RESOLVER = Symbol('CAPTURE_ENTITLEMENT_RESOLVER');
export const CAPTURE_API_CONFIG = Symbol('CAPTURE_API_CONFIG');

export class CaptureRepositoryConflictError extends Error {}
export class CaptureRepositoryNotFoundError extends Error {}
export class CaptureRepositoryTransientError extends Error {}
export class CaptureRepositoryConsentError extends Error {}
