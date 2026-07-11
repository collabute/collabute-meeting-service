import type {
  CaptureArtifactSnapshot,
  CaptureAttemptSnapshot,
  CapturePlatform,
  CaptureSessionStatus,
} from '../contracts/capture.types';
import type { MeetingCaptureProvider } from '../provider/meeting-capture-provider';
import type {
  CaptureAttemptLookupOutcome,
  MeetingCaptureAttemptLookup,
} from '../provider/meeting-capture-provider';

export type CapturePolicyMode =
  | 'DISABLED'
  | 'ASK_EACH'
  | 'HOSTED_ONLY'
  | 'SELECTED'
  | 'ALL_ELIGIBLE';

export interface CaptureCalendarEvent {
  id: string;
  organizationId: string;
  userId: string;
  externalEventId: string;
  startTime: Date;
  endTime: Date;
  meetingUrl: string | null;
  meetingPlatform: CapturePlatform | null;
  organizerIsSelf: boolean;
  selfResponseStatus: string | null;
  eventStatus: string | null;
  isDismissed: boolean;
  materialChangeVersion: number;
}

export interface CaptureAuthorization {
  policyId: string;
  policyScope: 'ORGANIZATION' | 'USER';
  policyVersion: number;
  consentReceiptId: string;
  policyMode: CapturePolicyMode;
  provider: string;
  botDisplayName: string;
  captureVideo: boolean;
  retentionHours: number;
  joinLeadSeconds: number;
  consentVersion: string;
  consentDisclosureSha256: string;
  consentOccurredAt: string;
  coreEntitled: boolean;
}

/**
 * Implemented by the identity/billing boundary. Scheduling deliberately cannot
 * infer entitlement or consent from a calendar event.
 */
export interface CaptureAuthorizationResolver {
  resolve(event: CaptureCalendarEvent): Promise<CaptureAuthorization | null>;
}

export interface CaptureSchedulerConfig {
  enabled: boolean;
  scheduledMinimumLeadSeconds: number;
  dispatchWindowSeconds: number;
}

export interface CaptureSessionPlan {
  sessionId: string;
  organizationId: string;
  calendarEventId: string;
  userId: string;
  meetingUrl: string;
  platform: CapturePlatform;
  scheduledJoinAt: Date;
  eventStartTime: Date;
  eventEndTime: Date;
  materialChangeVersion: number;
  provider: string;
  botDisplayName: string;
  captureVideo: boolean;
  retentionHours: number;
  policyId: string;
  policyScope: 'ORGANIZATION' | 'USER';
  policyVersion: number;
  consentReceiptId: string;
  policyMode: CapturePolicyMode;
  consentVersion: string;
  consentDisclosureSha256: string;
  consentOccurredAt: string;
}

export interface CaptureDispatchClaim extends CaptureSessionPlan {
  attemptId: string;
  attemptNumber: number;
  attemptIdempotencyKey: string;
  sessionVersion: number;
  botFence?: { authorityId: string; occurrenceId: string; generation: number };
}

export interface BotDispatchFence {
  authorityId: string;
  occurrenceId: string;
  generation: number;
}

export type PlanCalendarCaptureResult =
  | { status: 'disabled' }
  | { status: 'ineligible'; reason: string }
  | { status: 'planned'; sessionId: string; action: 'created' | 'unchanged' | 'rescheduled' }
  | { status: 'cancelled'; sessionId?: string };

export interface CaptureSchedulerStore {
  planSession(input: Omit<CaptureSessionPlan, 'sessionId'>): Promise<{
    sessionId: string;
    action: 'created' | 'unchanged' | 'rescheduled';
    replacedProviderAttemptId?: string;
    replacedAttemptWasActive?: boolean;
    replacementPending?: boolean;
  }>;
  cancelForCalendarEvent(
    organizationId: string,
    calendarEventId: string,
    materialChangeVersion: number,
    now: Date,
  ): Promise<{
    sessionId?: string;
    providerAttemptId?: string;
    active: boolean;
  }>;
  cancelForSession(
    organizationId: string,
    sessionId: string,
    now: Date,
  ): Promise<{ providerAttemptId?: string; active: boolean }>;
  confirmProviderCancellation(
    sessionId: string,
    replacement: boolean,
    now: Date,
    expected?: { attemptId: string; providerAttemptId: string },
  ): Promise<void>;
  claimDueSession(
    sessionId: string,
    now: Date,
    bot?: BotDispatchFence,
  ): Promise<CaptureDispatchClaim | null>;
  prepareRetry(
    organizationId: string,
    sessionId: string,
    now: Date,
    rejoin: boolean,
  ): Promise<{ providerAttemptId?: string; active: boolean } | null>;
  completeDispatch(
    claim: CaptureDispatchClaim,
    snapshot: CaptureAttemptSnapshot,
    now: Date,
  ): Promise<boolean>;
  releaseStaleDispatch(claim: CaptureDispatchClaim, now: Date): Promise<void>;
  markDispatchAmbiguous(claim: CaptureDispatchClaim, reason: string, now: Date): Promise<void>;
  markDispatchFailed(claim: CaptureDispatchClaim, reason: string, now: Date): Promise<void>;
  listDueSessions(now: Date, through: Date, limit: number): Promise<readonly string[]>;
  listActiveAttempts(
    updatedBefore: Date,
    limit: number,
  ): Promise<readonly CaptureReconcileAttempt[]>;
  listRecentUnresolved(since: Date, limit: number): Promise<readonly CaptureReconcileAttempt[]>;
  listStuckArtifacts(
    updatedBefore: Date,
    limit: number,
  ): Promise<readonly CaptureReconcileAttempt[]>;
  applyProviderSnapshot(
    attempt: CaptureReconcileAttempt,
    snapshot: CaptureAttemptSnapshot,
    artifacts: readonly CaptureArtifactSnapshot[],
    now: Date,
    replacementRequired?: boolean,
  ): Promise<{
    accepted: boolean;
    compensation: 'replacement' | 'cancel' | null;
  }>;
  resolveUnknownCreate(
    attempt: CaptureReconcileAttempt,
    outcome: Exclude<CaptureAttemptLookupOutcome, { kind: 'found' }>,
    now: Date,
  ): Promise<'not_found' | 'ambiguous' | 'provider_failure' | 'stale'>;
  recordProviderMediaDeleted(attempt: CaptureReconcileAttempt, now: Date): Promise<void>;
}

export interface CaptureReconcileAttempt {
  sessionId: string;
  organizationId: string;
  attemptId: string;
  attemptStatus: import('../contracts/capture.types').CaptureAttemptStatus;
  providerAttemptId: string | null;
  localCaptureId: string;
  status: CaptureSessionStatus;
  sessionVersion: number;
  materialChangeVersion: number | null;
  reservationMaterialChangeVersion: number | null;
  fatalObserved: boolean;
  lastAttemptEventAt: string | null;
  compensationPending: 'replacement' | 'cancel' | null;
  retentionHours: number;
  endedAt: Date | null;
  botAuthorityId?: string | null;
  botOccurrenceId?: string | null;
  botOwnershipGeneration?: number | null;
}

/** Recall list/search adapter used only to resolve uncertain creates by metadata. */
export type CaptureAttemptLookup = MeetingCaptureAttemptLookup;

export const CAPTURE_SCHEDULER_STORE = Symbol('CAPTURE_SCHEDULER_STORE');
export const CAPTURE_AUTHORIZATION_RESOLVER = Symbol('CAPTURE_AUTHORIZATION_RESOLVER');
export const CAPTURE_PROVIDER = Symbol('CAPTURE_PROVIDER');
export const CAPTURE_ATTEMPT_LOOKUP = Symbol('CAPTURE_ATTEMPT_LOOKUP');
export const CAPTURE_SCHEDULER_CONFIG = Symbol('CAPTURE_SCHEDULER_CONFIG');
export const CAPTURE_CLOCK = Symbol('CAPTURE_CLOCK');

export type CaptureProviderRegistry = ReadonlyMap<string, MeetingCaptureProvider>;
