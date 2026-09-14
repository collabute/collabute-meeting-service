import { createHash } from 'node:crypto';
import type {
  MeetingCaptureConsentSnapshot,
  MeetingCapturePolicySnapshot,
} from './meeting-capture';

export interface CaptureMembershipIdentity {
  organizationId: string;
  userId: string;
}

export interface CaptureMembershipSnapshot extends CaptureMembershipIdentity {
  membershipId: string;
}

export type CaptureCommandReservationOrigin =
  | 'WEB_USER'
  | 'CALENDAR_AUTOMATION'
  | 'SYSTEM_RECONCILER'
  | 'VENDOR_RETENTION'
  | 'BOT_EXECUTION';

export function deriveCaptureCommandActorKind(
  origin: CaptureCommandReservationOrigin,
  type: CaptureCommandType,
  targetKind: CaptureCommandTargetKind,
): 'SYSTEM' | 'USER' {
  if (
    origin === 'WEB_USER' &&
    ((type === 'PLAN' && targetKind === 'MANUAL') ||
      (['CANCEL', 'RETRY', 'REJOIN'].includes(type) && targetKind === 'SESSION'))
  ) {
    return 'USER';
  }
  if (
    (origin === 'CALENDAR_AUTOMATION' &&
      ((type === 'PLAN' && targetKind === 'CALENDAR') ||
        (type === 'CANCEL' && targetKind === 'CALENDAR') ||
        (type === 'RECONCILE' && targetKind === 'CALENDAR'))) ||
    (origin === 'SYSTEM_RECONCILER' && type === 'RECONCILE') ||
    (origin === 'VENDOR_RETENTION' && type === 'DELETE_VENDOR_MEDIA' && targetKind === 'SESSION') ||
    (origin === 'BOT_EXECUTION' && type === 'REJOIN' && targetKind === 'SESSION')
  ) {
    return 'SYSTEM';
  }
  throw new Error('Capture command origin is not authorized for this type and target');
}

export function reserveCaptureCommandActor(
  origin: CaptureCommandReservationOrigin,
  type: CaptureCommandType,
  targetKind: CaptureCommandTargetKind,
  requestedUserId: string | null,
  membership: CaptureMembershipSnapshot | null,
  organizationId: string,
): {
  actorKind: 'SYSTEM' | 'USER';
  actorUserIdSnapshot: string | null;
  actorMembershipIdSnapshot: string | null;
} {
  const actorKind = deriveCaptureCommandActorKind(origin, type, targetKind);
  if (actorKind === 'SYSTEM') {
    if (requestedUserId || membership) throw new Error('SYSTEM actor cannot carry user snapshots');
    return { actorKind, actorUserIdSnapshot: null, actorMembershipIdSnapshot: null };
  }
  if (
    !requestedUserId ||
    !membership ||
    membership.userId !== requestedUserId ||
    membership.organizationId !== organizationId
  ) {
    throw new Error('USER actor membership does not match the command tenant');
  }
  return {
    actorKind,
    actorUserIdSnapshot: requestedUserId,
    actorMembershipIdSnapshot: membership.membershipId,
  };
}

export async function reserveCaptureCommandInTransaction<TTransaction, TResult>(input: {
  db: { transaction(callback: (tx: TTransaction) => Promise<TResult>): Promise<TResult> };
  origin: CaptureCommandReservationOrigin;
  type: CaptureCommandType;
  targetKind: CaptureCommandTargetKind;
  requestedUserId: string | null;
  organizationId: string;
  loadMembership: (tx: TTransaction) => Promise<CaptureMembershipSnapshot | null>;
  reserve: (
    tx: TTransaction,
    actor: ReturnType<typeof reserveCaptureCommandActor>,
  ) => Promise<TResult>;
}): Promise<TResult> {
  return input.db.transaction(async (tx) => {
    const actorKind = deriveCaptureCommandActorKind(input.origin, input.type, input.targetKind);
    const membership = actorKind === 'USER' ? await input.loadMembership(tx) : null;
    const actor = reserveCaptureCommandActor(
      input.origin,
      input.type,
      input.targetKind,
      input.requestedUserId,
      membership,
      input.organizationId,
    );
    return input.reserve(tx, actor);
  });
}

export interface GrantedConsentReceiptContract {
  action: 'GRANTED';
  disclosureVersion: string;
  disclosureSha256: string;
}

export interface CaptureCommandIdentity {
  organizationId: string;
  idempotencyKey: string;
  requestFingerprint: string;
}

export type CaptureCommandType =
  | 'PLAN'
  | 'CANCEL'
  | 'RETRY'
  | 'REJOIN'
  | 'RECONCILE'
  | 'DELETE_VENDOR_MEDIA';
export type CaptureCommandStatus =
  | 'PENDING'
  | 'RETRY_PENDING'
  | 'PROCESSING'
  | 'SUCCEEDED'
  | 'DEAD_LETTERED'
  | 'CANCELLED';
export type CaptureCommandTargetKind = 'MANUAL' | 'CALENDAR' | 'SESSION' | 'GLOBAL';

export interface CaptureCommandTarget {
  kind: CaptureCommandTargetKind;
  sessionId?: string;
  calendarEventId?: string;
}

export interface CaptureCommandFingerprintInput {
  type: CaptureCommandType;
  target: CaptureCommandTarget;
  payloadVersion: 1;
  payload: Record<string, unknown>;
}

export interface CaptureCommandOwnershipFence {
  type: CaptureCommandType;
  targetKind: CaptureCommandTargetKind;
  occurrenceId: string | null;
  expectedOwnershipGeneration: number | null;
}

/** Legacy commands carry neither field; fenced PLAN may reserve generation zero. */
export function assertCaptureCommandOwnershipFence(input: CaptureCommandOwnershipFence): void {
  const legacy = input.occurrenceId === null && input.expectedOwnershipGeneration === null;
  if (legacy) return;
  if (
    !input.occurrenceId ||
    input.occurrenceId !== input.occurrenceId.trim() ||
    input.occurrenceId.length > 200 ||
    !Number.isSafeInteger(input.expectedOwnershipGeneration) ||
    Number(input.expectedOwnershipGeneration) < 0 ||
    (input.type !== 'PLAN' && Number(input.expectedOwnershipGeneration) === 0) ||
    input.targetKind === 'GLOBAL'
  ) {
    throw new Error('Capture command ownership fence is invalid');
  }
}

const PAYLOAD_KEYS: Record<string, readonly string[]> = {
  'PLAN:MANUAL': ['meetingUrl', 'platform', 'scheduledJoinAt', 'calendarEventId'],
  'PLAN:CALENDAR': ['materialChangeVersion'],
  'CANCEL:CALENDAR': ['materialChangeVersion', 'reasonCode'],
  'CANCEL:SESSION': ['reasonCode'],
  'RETRY:SESSION': ['reasonCode'],
  'REJOIN:SESSION': ['reasonCode'],
  'DELETE_VENDOR_MEDIA:SESSION': ['artifactTypes', 'reasonCode'],
  'RECONCILE:SESSION': ['reasonCode'],
  'RECONCILE:CALENDAR': ['materialChangeVersion', 'reasonCode'],
  'RECONCILE:GLOBAL': ['reasonCode'],
};

const REASON_CODES = new Set([
  'USER_REQUESTED',
  'SCHEDULE_CHANGED',
  'PROVIDER_RETRY',
  'STALE_STATE',
  'RECOVERY',
  'RETENTION_EXPIRED',
  'AUTOMATIC_POLICY',
]);
const ARTIFACT_TYPES = new Set(['TRANSCRIPT', 'AUDIO_MIXED', 'VIDEO_MIXED', 'PARTICIPANT_EVENTS']);

function assertPlainJson(value: unknown, path = 'payload'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path} contains a non-finite number`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPlainJson(entry, `${path}[${index}]`));
    return;
  }
  if (typeof value !== 'object') throw new Error(`${path} is not plain JSON`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} is not plain JSON`);
  }
  Object.entries(value as Record<string, unknown>).forEach(([key, entry]) =>
    assertPlainJson(entry, `${path}.${key}`),
  );
}

const CAPTURE_PAYLOAD_SECRET_KEY =
  /(?:lease[_-]?token|ownership[_-]?token|capability|authorization|bearer|api[_-]?key|secret|password)/i;

/** Commands are durable/outbox-visible; credentials belong only in the encrypted authority table. */
export function assertCaptureCommandPayloadHasNoSecrets(value: unknown, path = 'payload'): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertCaptureCommandPayloadHasNoSecrets(entry, `${path}[${index}]`),
    );
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (CAPTURE_PAYLOAD_SECRET_KEY.test(key)) {
      throw new Error(`${path} cannot contain capture credentials`);
    }
    assertCaptureCommandPayloadHasNoSecrets(entry, `${path}.${key}`);
  }
}

export function assertCaptureCommandTarget(input: CaptureCommandFingerprintInput): void {
  const { type, target, payload } = input;
  assertPlainJson(payload);
  assertCaptureCommandPayloadHasNoSecrets(payload);
  if (input.payloadVersion !== 1) throw new Error('Unsupported capture command payload version');
  const sessionOnly = ['RETRY', 'REJOIN', 'DELETE_VENDOR_MEDIA'].includes(type);
  const validTarget =
    (type === 'PLAN' &&
      ((target.kind === 'MANUAL' && !target.sessionId && !target.calendarEventId) ||
        (target.kind === 'CALENDAR' && !target.sessionId && Boolean(target.calendarEventId)))) ||
    (sessionOnly &&
      target.kind === 'SESSION' &&
      Boolean(target.sessionId) &&
      !target.calendarEventId) ||
    (type === 'CANCEL' &&
      ((target.kind === 'SESSION' && Boolean(target.sessionId) && !target.calendarEventId) ||
        (target.kind === 'CALENDAR' && !target.sessionId && Boolean(target.calendarEventId)))) ||
    (type === 'RECONCILE' &&
      ((target.kind === 'GLOBAL' && !target.sessionId && !target.calendarEventId) ||
        (target.kind === 'SESSION' && Boolean(target.sessionId) && !target.calendarEventId) ||
        (target.kind === 'CALENDAR' && !target.sessionId && Boolean(target.calendarEventId))));
  if (!validTarget) throw new Error('Capture command target does not match its type');

  const allowed = PAYLOAD_KEYS[`${type}:${target.kind}`];
  if (!allowed || Object.keys(payload).some((key) => !allowed.includes(key))) {
    throw new Error('Capture command payload contains fields outside schema version 1');
  }
  if (
    type === 'PLAN' &&
    target.kind === 'MANUAL' &&
    (typeof payload.meetingUrl !== 'string' || typeof payload.platform !== 'string')
  ) {
    throw new Error('Manual PLAN payload is invalid');
  }
  if (type === 'PLAN' && target.kind === 'MANUAL') {
    const url = new URL(String(payload.meetingUrl));
    const detectedPlatform =
      url.hostname === 'meet.google.com' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname)
        ? 'GOOGLE_MEET'
        : (url.hostname === 'zoom.us' || url.hostname.endsWith('.zoom.us')) &&
            /^\/(?:j|wc)\/\d+\/?$/.test(url.pathname)
          ? 'ZOOM'
          : null;
    if (
      url.protocol !== 'https:' ||
      !detectedPlatform ||
      url.username ||
      url.password ||
      url.hash ||
      url.toString() !== payload.meetingUrl ||
      payload.platform !== detectedPlatform
    ) {
      throw new Error('Manual PLAN meeting URL/platform is invalid');
    }
    if (
      payload.scheduledJoinAt !== undefined &&
      (typeof payload.scheduledJoinAt !== 'string' ||
        !Number.isFinite(Date.parse(payload.scheduledJoinAt)) ||
        new Date(payload.scheduledJoinAt).toISOString() !== payload.scheduledJoinAt)
    ) {
      throw new Error('Manual PLAN scheduledJoinAt is invalid');
    }
    if (
      payload.calendarEventId !== undefined &&
      (typeof payload.calendarEventId !== 'string' ||
        payload.calendarEventId !== payload.calendarEventId.trim() ||
        payload.calendarEventId.length < 1 ||
        payload.calendarEventId.length > 200)
    ) {
      throw new Error('Manual PLAN calendarEventId is invalid');
    }
  }
  if (
    target.kind === 'CALENDAR' &&
    (!Number.isInteger(payload.materialChangeVersion) ||
      Number(payload.materialChangeVersion) < 0 ||
      Number(payload.materialChangeVersion) > 2_147_483_647)
  ) {
    throw new Error('Calendar command payload is invalid');
  }
  if (type !== 'PLAN') {
    if (typeof payload.reasonCode !== 'string' || !REASON_CODES.has(payload.reasonCode)) {
      throw new Error('Capture command reason code is invalid');
    }
  }
  if (type === 'DELETE_VENDOR_MEDIA') {
    if (
      !Array.isArray(payload.artifactTypes) ||
      payload.artifactTypes.length === 0 ||
      payload.artifactTypes.some(
        (artifact) => typeof artifact !== 'string' || !ARTIFACT_TYPES.has(artifact),
      )
    ) {
      throw new Error('Vendor media artifact types are invalid');
    }
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

export function captureCommandFingerprint(input: CaptureCommandFingerprintInput): string {
  assertCaptureCommandTarget(input);
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(input)))
    .digest('hex');
}

export function resolveCaptureCommandReplay<TCommand extends CaptureCommandIdentity>(
  existing: TCommand | null | undefined,
  incoming: CaptureCommandIdentity,
): TCommand | null {
  if (
    incoming.idempotencyKey !== incoming.idempotencyKey.trim() ||
    incoming.idempotencyKey.length < 8 ||
    incoming.idempotencyKey.length > 128
  ) {
    throw new Error('Capture command idempotency key must be 8..128 trimmed characters');
  }
  if (!/^[0-9a-f]{64}$/.test(incoming.requestFingerprint)) {
    throw new Error('Capture command fingerprint must be lowercase SHA-256');
  }
  if (!existing) return null;
  if (
    existing.organizationId !== incoming.organizationId ||
    existing.idempotencyKey !== incoming.idempotencyKey
  ) {
    throw new Error('Capture command replay lookup crossed its idempotency boundary');
  }
  if (existing.requestFingerprint !== incoming.requestFingerprint) {
    throw new Error('Capture command idempotency key conflicts with a different request');
  }
  return existing;
}

export interface CaptureCommandLease {
  status: CaptureCommandStatus;
  attemptCount: number;
  maxAttempts: number;
  leaseGeneration: number;
  leaseExpiresAt: Date | null;
  nextRunAt: Date | null;
  processedAt: Date | null;
  lastErrorCode: string | null;
}

export interface CaptureCommandCas {
  expectedStatus: CaptureCommandStatus;
  expectedGeneration: number;
}

function isValidDate(value: Date | null): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

export const MAX_CAPTURE_COMMAND_LEASE_MS = 24 * 60 * 60 * 1000;

/** Meeting-service stores must use these expected status/generation values in the SQL WHERE and require rowCount=1. */
export function nextCaptureCommandLease(
  command: CaptureCommandLease,
  cas: CaptureCommandCas,
  now: Date,
  leaseDurationMs: number,
): CaptureCommandLease {
  if (!isValidDate(now)) throw new Error('Capture command now must be a valid date');
  if (
    !Number.isSafeInteger(leaseDurationMs) ||
    leaseDurationMs <= 0 ||
    leaseDurationMs > MAX_CAPTURE_COMMAND_LEASE_MS
  ) {
    throw new Error('Capture command lease duration must be a positive integer up to 24 hours');
  }
  if (command.status !== cas.expectedStatus || command.leaseGeneration !== cas.expectedGeneration) {
    throw new Error('Capture command CAS is stale');
  }
  if (command.attemptCount >= command.maxAttempts) {
    throw new Error('Capture command exhausted its attempts');
  }
  const duePending =
    (command.status === 'PENDING' || command.status === 'RETRY_PENDING') &&
    isValidDate(command.nextRunAt) &&
    command.nextRunAt <= now;
  const expiredProcessing =
    command.status === 'PROCESSING' &&
    isValidDate(command.leaseExpiresAt) &&
    command.leaseExpiresAt <= now;
  if (!duePending && !expiredProcessing) throw new Error('Capture command is not leaseable');
  const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
  if (!isValidDate(leaseExpiresAt)) throw new Error('Computed capture command expiry is invalid');
  return {
    ...command,
    status: 'PROCESSING',
    attemptCount: command.attemptCount + 1,
    leaseGeneration: command.leaseGeneration + 1,
    leaseExpiresAt,
    nextRunAt: null,
    processedAt: null,
  };
}

export function assertCaptureCommandLease(
  command: CaptureCommandLease,
  cas: CaptureCommandCas,
  now: Date,
): void {
  if (!isValidDate(now)) throw new Error('Capture command now must be a valid date');
  if (
    command.status !== 'PROCESSING' ||
    cas.expectedStatus !== 'PROCESSING' ||
    command.leaseGeneration !== cas.expectedGeneration ||
    !isValidDate(command.leaseExpiresAt) ||
    command.leaseExpiresAt <= now
  ) {
    throw new Error('Capture command lease is stale');
  }
}

export type CaptureCommandErrorCode =
  | 'RECALL_RATE_LIMIT'
  | 'RECALL_UNAVAILABLE'
  | 'RECALL_AUTH'
  | 'INVALID_TARGET'
  | 'LEASE_EXHAUSTED'
  | 'INTERNAL_RETRYABLE'
  | 'INTERNAL_FATAL';

const ERROR_MESSAGES: Record<CaptureCommandErrorCode, string> = {
  RECALL_RATE_LIMIT: 'Capture provider rate limited the request.',
  RECALL_UNAVAILABLE: 'Capture provider is temporarily unavailable.',
  RECALL_AUTH: 'Capture provider authentication failed.',
  INVALID_TARGET: 'Capture command target is invalid.',
  LEASE_EXHAUSTED: 'Capture command exhausted its attempts.',
  INTERNAL_RETRYABLE: 'Capture command failed with a retryable internal error.',
  INTERNAL_FATAL: 'Capture command failed with a terminal internal error.',
};

export function captureCommandErrorMessage(code: CaptureCommandErrorCode): string {
  return ERROR_MESSAGES[code];
}

export type CapturePreferredMode = 'BOT' | 'LOCAL_SYSTEM_AUDIO' | 'DISABLED';
export type CaptureSurface = 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION' | 'AUTOMATION' | 'LEGACY';
export type CaptureOwnerMode = Exclude<CapturePreferredMode, 'DISABLED'>;
export type CaptureOwnershipState =
  | 'RESERVED'
  | 'CLAIMED'
  | 'ACTIVE'
  | 'RELEASING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'EXPIRED';

export const CAPTURE_HEARTBEAT_INTERVAL_MS = 15_000;
export const CAPTURE_OWNERSHIP_LEASE_MS = 45_000;
export const CAPTURE_OWNERSHIP_RECOVERY_GRACE_MS = 90_000;
export const CAPTURE_OCCURRENCE_BUCKET_MS = 5 * 60_000;

export interface CaptureOccurrenceIdentity {
  platform: 'GOOGLE_MEET' | 'ZOOM';
  canonicalTargetSha256: string;
  scheduledAnchor: Date;
  scheduledAnchorBucket: number;
  occurrenceKeySha256: string;
}

/**
 * Returns hashes only. Query parameters (including Zoom pwd) and the raw URL
 * never enter occurrence identity or audit storage.
 */
export function canonicalCaptureOccurrenceIdentity(
  meetingUrl: string,
  scheduledAnchorInput: Date | string,
): CaptureOccurrenceIdentity {
  if (typeof meetingUrl !== 'string' || meetingUrl.length < 1 || meetingUrl.length > 2048) {
    throw new Error('Capture occurrence meeting URL is invalid');
  }
  let url: URL;
  try {
    url = new URL(meetingUrl);
  } catch {
    throw new Error('Capture occurrence meeting URL is invalid');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port) {
    throw new Error('Capture occurrence meeting URL is invalid');
  }

  const hostname = url.hostname.toLowerCase();
  let platform: CaptureOccurrenceIdentity['platform'];
  let canonicalTarget: string;
  const meetMatch = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i.exec(url.pathname);
  const zoomMatch = /^\/(?:j|wc)\/(\d+)\/?$/.exec(url.pathname);
  if (hostname === 'meet.google.com' && meetMatch) {
    platform = 'GOOGLE_MEET';
    canonicalTarget = `google-meet:${meetMatch[1].toLowerCase()}`;
  } else if ((hostname === 'zoom.us' || hostname.endsWith('.zoom.us')) && zoomMatch) {
    platform = 'ZOOM';
    // Numeric Zoom meeting IDs identify the same occurrence across the global,
    // regional and vanity hosts users may receive for one call.
    canonicalTarget = `zoom:${zoomMatch[1]}`;
  } else {
    throw new Error('Capture occurrence supports direct Google Meet and Zoom URLs only');
  }

  const scheduledAnchor =
    scheduledAnchorInput instanceof Date
      ? new Date(scheduledAnchorInput.getTime())
      : new Date(scheduledAnchorInput);
  if (!isValidDate(scheduledAnchor)) throw new Error('Capture occurrence anchor is invalid');
  const scheduledAnchorBucket = Math.floor(
    scheduledAnchor.getTime() / CAPTURE_OCCURRENCE_BUCKET_MS,
  );
  if (!Number.isSafeInteger(scheduledAnchorBucket) || scheduledAnchorBucket < 0) {
    throw new Error('Capture occurrence anchor bucket is invalid');
  }
  const canonicalTargetSha256 = createHash('sha256').update(canonicalTarget).digest('hex');
  const occurrenceKeySha256 = createHash('sha256')
    .update(`${platform}|${canonicalTargetSha256}|${scheduledAnchorBucket}`)
    .digest('hex');
  return {
    platform,
    canonicalTargetSha256,
    scheduledAnchor,
    scheduledAnchorBucket,
    occurrenceKeySha256,
  };
}

export interface CapturePreferenceContract {
  id: string;
  organizationId: string;
  userId: string;
  membershipId: string;
  webMode: 'BOT' | 'DISABLED';
  desktopMode: CapturePreferredMode;
  version: number;
}

export const DEFAULT_CAPTURE_PREFERENCE: Pick<
  CapturePreferenceContract,
  'webMode' | 'desktopMode' | 'version'
> = {
  webMode: 'BOT',
  desktopMode: 'LOCAL_SYSTEM_AUDIO',
  version: 1,
};

export function nextCapturePreferenceVersion(
  current: CapturePreferenceContract,
  expected: Pick<
    CapturePreferenceContract,
    'id' | 'organizationId' | 'userId' | 'membershipId' | 'version'
  >,
  patch: Pick<CapturePreferenceContract, 'webMode' | 'desktopMode'>,
): CapturePreferenceContract {
  if (
    current.id !== expected.id ||
    current.organizationId !== expected.organizationId ||
    current.userId !== expected.userId ||
    current.membershipId !== expected.membershipId ||
    current.version !== expected.version
  ) {
    throw new Error('Capture preference CAS is stale');
  }
  if (!['BOT', 'DISABLED'].includes(patch.webMode)) {
    throw new Error('Web capture preference must be BOT or DISABLED');
  }
  if (!['BOT', 'LOCAL_SYSTEM_AUDIO', 'DISABLED'].includes(patch.desktopMode)) {
    throw new Error('Desktop capture preference is invalid');
  }
  return { ...current, ...patch, version: current.version + 1 };
}

export function defaultCapturePreferenceForMembership(
  id: string,
  membership: CaptureMembershipSnapshot,
): CapturePreferenceContract {
  if (!id.trim() || id.length > 200 || !membership.membershipId.trim()) {
    throw new Error('Capture preference membership identity is invalid');
  }
  return {
    id,
    organizationId: membership.organizationId,
    userId: membership.userId,
    membershipId: membership.membershipId,
    ...DEFAULT_CAPTURE_PREFERENCE,
  };
}

export interface CaptureModeControlsContract {
  allowWebBot: boolean;
  allowDesktopBot: boolean;
  allowDesktopLocal: boolean;
  allowCalendarAutomation: boolean;
  forcedWebMode: 'BOT' | 'DISABLED' | null;
  forcedDesktopMode: CapturePreferredMode | null;
  webBotRolloutPercent: number;
  desktopBotRolloutPercent: number;
  ownershipEnforcementPercent: number;
}

export const DEFAULT_CAPTURE_MODE_CONTROLS: CaptureModeControlsContract = {
  allowWebBot: true,
  // A desktop BOT still requires an explicit, persisted user policy. Keeping
  // this capability enabled lets the profile-level meeting-bot opt-in take
  // effect without changing the default desktop preference (local audio).
  allowDesktopBot: true,
  allowDesktopLocal: true,
  // Calendar capture and explicit desktop bot requests remain individually
  // opt-in through a user's ALL_ELIGIBLE policy.
  allowCalendarAutomation: true,
  forcedWebMode: null,
  forcedDesktopMode: null,
  webBotRolloutPercent: 100,
  desktopBotRolloutPercent: 100,
  ownershipEnforcementPercent: 0,
};

export function resolvePreferredCaptureMode(input: {
  surface: CaptureSurface;
  preference?: Pick<CapturePreferenceContract, 'webMode' | 'desktopMode'> | null;
  controls?: CaptureModeControlsContract | null;
  /** Stable tenant/user/session key; never use a random per-request value. */
  cohortKey: string;
}): {
  mode: CapturePreferredMode;
  decisionSource: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
  enforced: boolean;
} {
  if (!['WEB', 'DESKTOP', 'BROWSER_EXTENSION', 'AUTOMATION', 'LEGACY'].includes(input.surface)) {
    throw new Error('Capture surface is invalid');
  }
  if (
    typeof input.cohortKey !== 'string' ||
    input.cohortKey !== input.cohortKey.trim() ||
    input.cohortKey.length < 8 ||
    input.cohortKey.length > 512
  ) {
    throw new Error('Capture cohort key is invalid');
  }
  const cohort =
    Number.parseInt(createHash('sha256').update(input.cohortKey).digest('hex').slice(0, 8), 16) %
    100;
  const controls = input.controls ?? DEFAULT_CAPTURE_MODE_CONTROLS;
  const preference = input.preference ?? DEFAULT_CAPTURE_PREFERENCE;
  const enforced = cohort < controls.ownershipEnforcementPercent;
  if (input.surface === 'LEGACY') {
    return { mode: 'LOCAL_SYSTEM_AUDIO', decisionSource: 'LEGACY', enforced };
  }
  if (input.surface === 'AUTOMATION') {
    return {
      mode: controls.allowCalendarAutomation && controls.allowWebBot ? 'BOT' : 'DISABLED',
      decisionSource: 'ORGANIZATION_POLICY',
      enforced,
    };
  }
  if (input.surface === 'WEB' || input.surface === 'BROWSER_EXTENSION') {
    if (controls.forcedWebMode) {
      if (controls.forcedWebMode === 'BOT' && !controls.allowWebBot) {
        throw new Error('Forced web BOT mode conflicts with organization controls');
      }
      return {
        mode: controls.forcedWebMode,
        decisionSource: 'ORGANIZATION_POLICY',
        enforced,
      };
    }
    return {
      mode:
        preference.webMode === 'BOT' &&
        controls.allowWebBot &&
        cohort < controls.webBotRolloutPercent
          ? 'BOT'
          : 'DISABLED',
      decisionSource: input.preference ? 'USER_PREFERENCE' : 'SURFACE_DEFAULT',
      enforced,
    };
  }
  if (controls.forcedDesktopMode) {
    const forced = controls.forcedDesktopMode;
    if (
      (forced === 'BOT' && !controls.allowDesktopBot) ||
      (forced === 'LOCAL_SYSTEM_AUDIO' && !controls.allowDesktopLocal)
    ) {
      throw new Error('Forced desktop mode conflicts with organization controls');
    }
    return { mode: forced, decisionSource: 'ORGANIZATION_POLICY', enforced };
  }
  const desired = preference.desktopMode;
  if (desired === 'BOT') {
    return {
      mode:
        controls.allowDesktopBot && cohort < controls.desktopBotRolloutPercent
          ? 'BOT'
          : controls.allowDesktopLocal
            ? 'LOCAL_SYSTEM_AUDIO'
            : 'DISABLED',
      decisionSource: input.preference ? 'USER_PREFERENCE' : 'SURFACE_DEFAULT',
      enforced,
    };
  }
  if (desired === 'LOCAL_SYSTEM_AUDIO') {
    return {
      mode: controls.allowDesktopLocal ? desired : 'DISABLED',
      decisionSource: input.preference ? 'USER_PREFERENCE' : 'SURFACE_DEFAULT',
      enforced,
    };
  }
  return {
    mode: 'DISABLED',
    decisionSource: input.preference ? 'USER_PREFERENCE' : 'SURFACE_DEFAULT',
    enforced,
  };
}

export interface CaptureOwnershipLeaseContract {
  state: CaptureOwnershipState;
  ownerMode: CaptureOwnerMode;
  ownerSurface: CaptureSurface;
  generation: number;
  leaseTokenSha256: string | null;
  leaseExpiresAt: Date | null;
  heartbeatAt: Date | null;
  claimedAt: Date | null;
  activatedAt: Date | null;
  releasedAt: Date | null;
  botSessionId: string | null;
  localMeetingId: string | null;
}

const OWNERSHIP_TRANSITIONS: Record<CaptureOwnershipState, readonly CaptureOwnershipState[]> = {
  RESERVED: ['CLAIMED', 'CANCELLED', 'EXPIRED'],
  CLAIMED: ['ACTIVE', 'RELEASING', 'CANCELLED', 'EXPIRED'],
  ACTIVE: ['RELEASING', 'COMPLETED', 'EXPIRED'],
  RELEASING: ['COMPLETED', 'CANCELLED', 'EXPIRED'],
  COMPLETED: [],
  CANCELLED: ['CLAIMED'],
  EXPIRED: ['CLAIMED'],
};

export function assertCaptureOwnershipTransition(
  from: CaptureOwnershipState,
  to: CaptureOwnershipState,
): void {
  if (!OWNERSHIP_TRANSITIONS[from]?.includes(to)) {
    throw new Error(`Capture ownership transition ${from} -> ${to} is invalid`);
  }
}

export function hashCaptureOwnershipLeaseToken(token: string): string {
  if (
    typeof token !== 'string' ||
    token !== token.trim() ||
    token.length < 32 ||
    token.length > 512
  ) {
    throw new Error('Capture ownership lease token must be 32..512 trimmed characters');
  }
  return createHash('sha256').update(token).digest('hex');
}

function assertOwnerSurface(mode: CaptureOwnerMode, surface: CaptureSurface): void {
  const valid =
    (mode === 'BOT' && ['WEB', 'DESKTOP', 'BROWSER_EXTENSION', 'AUTOMATION'].includes(surface)) ||
    (mode === 'LOCAL_SYSTEM_AUDIO' && ['DESKTOP', 'LEGACY'].includes(surface));
  if (!valid) throw new Error('Capture owner mode is not allowed on this surface');
}

export function claimCaptureOwnership(
  current: CaptureOwnershipLeaseContract | null,
  input: {
    expectedGeneration: number;
    ownerMode: CaptureOwnerMode;
    ownerSurface: CaptureSurface;
    leaseToken: string;
    now: Date;
  },
): CaptureOwnershipLeaseContract {
  if (!isValidDate(input.now)) throw new Error('Capture ownership now must be valid');
  assertOwnerSurface(input.ownerMode, input.ownerSurface);
  if (current === null) {
    if (input.expectedGeneration !== 0) throw new Error('Capture ownership CAS is stale');
  } else {
    if (current.generation !== input.expectedGeneration) {
      throw new Error('Capture ownership CAS is stale');
    }
    if (!['CANCELLED', 'EXPIRED'].includes(current.state)) {
      throw new Error('Capture ownership is still fenced');
    }
  }
  const generation = (current?.generation ?? 0) + 1;
  return {
    state: 'CLAIMED',
    ownerMode: input.ownerMode,
    ownerSurface: input.ownerSurface,
    generation,
    leaseTokenSha256: hashCaptureOwnershipLeaseToken(input.leaseToken),
    leaseExpiresAt: new Date(input.now.getTime() + CAPTURE_OWNERSHIP_LEASE_MS),
    heartbeatAt: input.now,
    claimedAt: input.now,
    activatedAt: null,
    releasedAt: null,
    botSessionId: null,
    localMeetingId: null,
  };
}

export function heartbeatCaptureOwnership(
  current: CaptureOwnershipLeaseContract,
  input: { expectedGeneration: number; leaseToken: string; now: Date },
): CaptureOwnershipLeaseContract {
  if (!isValidDate(input.now)) throw new Error('Capture ownership now must be valid');
  if (
    current.generation !== input.expectedGeneration ||
    !current.leaseTokenSha256 ||
    current.leaseTokenSha256 !== hashCaptureOwnershipLeaseToken(input.leaseToken) ||
    !isValidDate(current.leaseExpiresAt) ||
    current.leaseExpiresAt <= input.now ||
    (isValidDate(current.heartbeatAt) && input.now < current.heartbeatAt) ||
    !['RESERVED', 'CLAIMED', 'ACTIVE', 'RELEASING'].includes(current.state)
  ) {
    throw new Error('Capture ownership heartbeat is stale');
  }
  return {
    ...current,
    heartbeatAt: input.now,
    leaseExpiresAt: new Date(input.now.getTime() + CAPTURE_OWNERSHIP_LEASE_MS),
  };
}

export function activateCaptureOwnership(
  current: CaptureOwnershipLeaseContract,
  input: {
    expectedGeneration: number;
    leaseToken: string;
    now: Date;
    botSessionId?: string;
    localMeetingId?: string;
  },
): CaptureOwnershipLeaseContract {
  if (!isValidDate(input.now)) throw new Error('Capture ownership now must be valid');
  if (
    current.state !== 'CLAIMED' ||
    current.generation !== input.expectedGeneration ||
    !current.leaseTokenSha256 ||
    current.leaseTokenSha256 !== hashCaptureOwnershipLeaseToken(input.leaseToken) ||
    !isValidDate(current.claimedAt) ||
    !isValidDate(current.leaseExpiresAt) ||
    input.now < current.claimedAt ||
    current.leaseExpiresAt <= input.now
  ) {
    throw new Error('Capture ownership activation is stale');
  }
  const botSessionId = input.botSessionId?.trim() || null;
  const localMeetingId = input.localMeetingId?.trim() || null;
  if (
    (current.ownerMode === 'BOT' && (!botSessionId || localMeetingId)) ||
    (current.ownerMode === 'LOCAL_SYSTEM_AUDIO' && (!localMeetingId || botSessionId))
  ) {
    throw new Error('Capture ownership activation requires the correct owner link');
  }
  return {
    ...current,
    state: 'ACTIVE',
    activatedAt: input.now,
    botSessionId,
    localMeetingId,
  };
}

export function releaseCaptureOwnership(
  current: CaptureOwnershipLeaseContract,
  input: {
    expectedGeneration: number;
    leaseToken: string;
    terminalState: 'COMPLETED' | 'CANCELLED';
    now: Date;
  },
): CaptureOwnershipLeaseContract {
  if (!isValidDate(input.now)) throw new Error('Capture ownership now must be valid');
  if (!['COMPLETED', 'CANCELLED'].includes(input.terminalState)) {
    throw new Error('Voluntary capture ownership release state is invalid');
  }
  if (
    current.generation !== input.expectedGeneration ||
    !current.leaseTokenSha256 ||
    current.leaseTokenSha256 !== hashCaptureOwnershipLeaseToken(input.leaseToken)
  ) {
    throw new Error('Capture ownership release is stale');
  }
  assertCaptureOwnershipTransition(current.state, input.terminalState);
  const latestActivity = [current.claimedAt, current.activatedAt, current.heartbeatAt]
    .filter(isValidDate)
    .reduce((latest, value) => Math.max(latest, value.getTime()), 0);
  if (input.now.getTime() < latestActivity) {
    throw new Error('Capture ownership release time is stale');
  }
  return {
    ...current,
    state: input.terminalState,
    leaseTokenSha256: null,
    leaseExpiresAt: null,
    releasedAt: input.now,
  };
}

export interface CaptureOwnershipIdentity {
  ownershipId: string;
  organizationId: string;
  occurrenceId: string;
}

/**
 * Recovery never needs the dead owner's secret. The repository must persist
 * this proposal with identity + exact state/generation/lease predicates.
 */
export function recoverCaptureOwnership(
  current: CaptureOwnershipLeaseContract & CaptureOwnershipIdentity,
  input: CaptureOwnershipIdentity & {
    observedGeneration: number;
    ownerMode: CaptureOwnerMode;
    ownerSurface: CaptureSurface;
    allowSurfaceChange?: boolean;
    replacementLeaseToken: string;
    now: Date;
  },
): CaptureOwnershipLeaseContract & CaptureOwnershipIdentity {
  if (!isValidDate(input.now)) throw new Error('Capture ownership now must be valid');
  if (
    current.ownershipId !== input.ownershipId ||
    current.organizationId !== input.organizationId ||
    current.occurrenceId !== input.occurrenceId ||
    current.generation !== input.observedGeneration ||
    !isValidDate(current.leaseExpiresAt) ||
    !['RESERVED', 'CLAIMED', 'ACTIVE', 'RELEASING'].includes(current.state)
  ) {
    throw new Error('Capture ownership recovery observation is stale');
  }
  assertOwnerSurface(input.ownerMode, input.ownerSurface);
  if (input.ownerMode !== current.ownerMode) {
    throw new Error('Capture ownership recovery requires an explicit cross-mode handoff');
  }
  if (input.ownerSurface !== current.ownerSurface && input.allowSurfaceChange !== true) {
    throw new Error('Capture ownership recovery surface change is not rollout-authorized');
  }
  const recoverableAt = current.leaseExpiresAt.getTime() + CAPTURE_OWNERSHIP_RECOVERY_GRACE_MS;
  if (input.now.getTime() < recoverableAt) {
    throw new Error('Capture ownership recovery grace is active');
  }
  return {
    ...current,
    state: 'CLAIMED',
    ownerMode: input.ownerMode,
    ownerSurface: input.ownerSurface,
    generation: current.generation + 1,
    leaseTokenSha256: hashCaptureOwnershipLeaseToken(input.replacementLeaseToken),
    leaseExpiresAt: new Date(input.now.getTime() + CAPTURE_OWNERSHIP_LEASE_MS),
    heartbeatAt: input.now,
    claimedAt: input.now,
    activatedAt: null,
    releasedAt: null,
    botSessionId: null,
    localMeetingId: null,
  };
}

export async function recoverCaptureOwnershipAtomically(input: {
  current: CaptureOwnershipLeaseContract & CaptureOwnershipIdentity;
  proposal: Parameters<typeof recoverCaptureOwnership>[1];
  compareAndSwap: (
    observed: CaptureOwnershipIdentity & {
      generation: number;
      state: CaptureOwnershipState;
      leaseExpiresAt: Date;
    },
    next: CaptureOwnershipLeaseContract & CaptureOwnershipIdentity,
  ) => Promise<boolean>;
}): Promise<CaptureOwnershipLeaseContract & CaptureOwnershipIdentity> {
  const next = recoverCaptureOwnership(input.current, input.proposal);
  const swapped = await input.compareAndSwap(
    {
      ownershipId: input.current.ownershipId,
      organizationId: input.current.organizationId,
      occurrenceId: input.current.occurrenceId,
      generation: input.current.generation,
      state: input.current.state,
      leaseExpiresAt: input.current.leaseExpiresAt!,
    },
    next,
  );
  if (!swapped) throw new Error('Capture ownership recovery CAS lost');
  return next;
}

export const CAPTURE_OWNERSHIP_AUDIT_REASONS = [
  'SURFACE_DEFAULT',
  'USER_PREFERENCE',
  'OCCURRENCE_OVERRIDE',
  'ORGANIZATION_POLICY',
  'LEGACY_COMPATIBILITY',
  'USER_REQUESTED',
  'LEASE_EXPIRED',
  'PROVIDER_FAILED',
  'STALE_GENERATION',
  'OWNER_CONFLICT',
  'MEETING_ENDED',
  'ROLLOUT_DISABLED',
] as const;

export function assertCaptureOwnershipAuditReason(value: string): void {
  if (!(CAPTURE_OWNERSHIP_AUDIT_REASONS as readonly string[]).includes(value)) {
    throw new Error('Capture ownership audit reason is not allowlisted');
  }
}

export function hashCaptureClientSessionSid(sid: string): string {
  if (typeof sid !== 'string' || sid !== sid.trim() || sid.length < 8 || sid.length > 512) {
    throw new Error('Capture client session sid is invalid');
  }
  return createHash('sha256').update(sid).digest('hex');
}

export function hashCaptureInstallationId(installationId: string): string {
  if (
    typeof installationId !== 'string' ||
    installationId !== installationId.trim() ||
    installationId.length < 16 ||
    installationId.length > 200 ||
    !/^[A-Za-z0-9_-]+$/.test(installationId)
  ) {
    throw new Error('Capture installation ID is not canonical');
  }
  return createHash('sha256').update(installationId).digest('hex');
}

export interface CaptureClientSessionProvenanceContract {
  sessionSidSha256: string;
  surface: 'WEB' | 'DESKTOP' | 'LEGACY';
  installationIdSha256: string | null;
  membershipId: string | null;
  userId: string | null;
  organizationId: string | null;
  membershipIdSnapshot: string;
  userIdSnapshot: string;
  organizationIdSnapshot: string;
  issuedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  version: number;
}

export function createCaptureClientSessionProvenance(input: {
  verifiedSid: string;
  surface: 'WEB' | 'DESKTOP' | 'LEGACY';
  installationIdSha256?: string | null;
  membership: CaptureMembershipSnapshot;
  issuedAt: Date;
  expiresAt: Date;
  now: Date;
}): CaptureClientSessionProvenanceContract {
  if (
    !isValidDate(input.now) ||
    !isValidDate(input.issuedAt) ||
    !isValidDate(input.expiresAt) ||
    input.issuedAt > input.now ||
    input.expiresAt <= input.issuedAt ||
    !input.membership.membershipId.trim() ||
    !input.membership.organizationId.trim() ||
    !input.membership.userId.trim()
  ) {
    throw new Error('Capture client session provenance is invalid');
  }
  const suppliedInstallationHash = input.installationIdSha256 ?? null;
  if (suppliedInstallationHash && !/^[0-9a-f]{64}$/.test(suppliedInstallationHash)) {
    throw new Error('Capture installation hash is not canonical');
  }
  if (input.surface === 'DESKTOP' && !suppliedInstallationHash) {
    throw new Error('Desktop capture provenance requires an installation ID');
  }
  if (input.surface !== 'DESKTOP' && suppliedInstallationHash) {
    throw new Error('Only desktop capture provenance may bind an installation ID');
  }
  return {
    sessionSidSha256: hashCaptureClientSessionSid(input.verifiedSid),
    surface: input.surface,
    installationIdSha256: suppliedInstallationHash,
    membershipId: input.membership.membershipId,
    userId: input.membership.userId,
    organizationId: input.membership.organizationId,
    membershipIdSnapshot: input.membership.membershipId,
    userIdSnapshot: input.membership.userId,
    organizationIdSnapshot: input.membership.organizationId,
    issuedAt: new Date(input.issuedAt),
    expiresAt: new Date(input.expiresAt),
    revokedAt: null,
    version: 1,
  };
}

export function resolveCaptureClientSessionProvenance(
  current: CaptureClientSessionProvenanceContract,
  input: {
    verifiedSid: string;
    membership: CaptureMembershipIdentity & { membershipId: string };
    now: Date;
  },
): Pick<CaptureClientSessionProvenanceContract, 'surface' | 'installationIdSha256' | 'version'> {
  if (
    !isValidDate(input.now) ||
    current.sessionSidSha256 !== hashCaptureClientSessionSid(input.verifiedSid) ||
    current.revokedAt !== null ||
    input.now < current.issuedAt ||
    current.expiresAt <= input.now ||
    current.membershipId === null ||
    current.userId === null ||
    current.organizationId === null ||
    current.membershipId !== current.membershipIdSnapshot ||
    current.userId !== current.userIdSnapshot ||
    current.organizationId !== current.organizationIdSnapshot ||
    input.membership.membershipId !== current.membershipIdSnapshot ||
    input.membership.userId !== current.userIdSnapshot ||
    input.membership.organizationId !== current.organizationIdSnapshot
  ) {
    throw new Error('Capture client session provenance is not authoritative');
  }
  return {
    surface: current.surface,
    installationIdSha256: current.installationIdSha256,
    version: current.version,
  };
}

export function rotateCaptureClientSessionProvenance(
  current: CaptureClientSessionProvenanceContract,
  input: {
    expectedVersion: number;
    currentVerifiedSid: string;
    nextVerifiedSid: string;
    nextExpiresAt: Date;
    now: Date;
    allowExpiredStableSidRefresh?: boolean;
  },
): CaptureClientSessionProvenanceContract {
  if (
    current.version !== input.expectedVersion ||
    current.sessionSidSha256 !== hashCaptureClientSessionSid(input.currentVerifiedSid)
  ) {
    throw new Error('Capture client session provenance CAS is stale');
  }
  if (
    current.revokedAt !== null ||
    !isValidDate(input.now) ||
    input.now < current.issuedAt ||
    (current.expiresAt <= input.now &&
      !(
        input.allowExpiredStableSidRefresh === true &&
        input.currentVerifiedSid === input.nextVerifiedSid
      )) ||
    !isValidDate(input.nextExpiresAt) ||
    input.nextExpiresAt <= input.now
  ) {
    throw new Error('Capture client session provenance cannot be rotated');
  }
  return {
    ...current,
    sessionSidSha256: hashCaptureClientSessionSid(input.nextVerifiedSid),
    expiresAt: new Date(input.nextExpiresAt),
    version: current.version + 1,
  };
}

export function revokeCaptureClientSessionProvenance(
  current: CaptureClientSessionProvenanceContract,
  input: { expectedVersion: number; verifiedSid: string; now: Date },
): CaptureClientSessionProvenanceContract {
  if (
    current.version !== input.expectedVersion ||
    current.sessionSidSha256 !== hashCaptureClientSessionSid(input.verifiedSid) ||
    !isValidDate(input.now) ||
    input.now < current.issuedAt
  ) {
    throw new Error('Capture client session provenance CAS is stale');
  }
  if (current.revokedAt !== null) return current;
  return { ...current, revokedAt: new Date(input.now), version: current.version + 1 };
}

export function retryCaptureCommand(
  command: CaptureCommandLease,
  cas: CaptureCommandCas,
  nextRunAt: Date,
  errorCode: CaptureCommandErrorCode,
  now: Date,
): CaptureCommandLease {
  assertCaptureCommandLease(command, cas, now);
  if (!isValidDate(nextRunAt)) throw new Error('Retry nextRunAt must be a valid date');
  if (nextRunAt <= now) throw new Error('Retry must be scheduled in the future');
  return {
    ...command,
    status: 'RETRY_PENDING',
    leaseExpiresAt: null,
    nextRunAt,
    processedAt: null,
    lastErrorCode: errorCode,
  };
}

export function completeCaptureCommand(
  command: CaptureCommandLease,
  cas: CaptureCommandCas,
  status: 'SUCCEEDED' | 'DEAD_LETTERED' | 'CANCELLED',
  now: Date,
): CaptureCommandLease {
  assertCaptureCommandLease(command, cas, now);
  return {
    ...command,
    status,
    leaseExpiresAt: null,
    nextRunAt: null,
    processedAt: now,
    lastErrorCode: status === 'DEAD_LETTERED' ? command.lastErrorCode : null,
  };
}

export function requeueDeadLetteredCaptureCommand(
  command: CaptureCommandLease,
  now: Date,
): CaptureCommandLease {
  if (!isValidDate(now)) throw new Error('Capture command now must be a valid date');
  if (command.status !== 'DEAD_LETTERED' || !isValidDate(command.processedAt)) {
    throw new Error('Only a processed dead-lettered capture command can be requeued');
  }
  return {
    ...command,
    status: 'PENDING',
    attemptCount: 0,
    leaseExpiresAt: null,
    nextRunAt: now,
    processedAt: null,
    lastErrorCode: null,
  };
}

export interface CapturePolicyCasIdentity {
  id: string;
  organizationId: string;
  version: number;
}

export function nextCapturePolicyVersion(
  current: CapturePolicyCasIdentity,
  expected: CapturePolicyCasIdentity,
): CapturePolicyCasIdentity {
  if (
    current.id !== expected.id ||
    current.organizationId !== expected.organizationId ||
    current.version !== expected.version
  ) {
    throw new Error('Capture policy CAS is stale');
  }
  return { ...current, version: current.version + 1 };
}

export function normalizeGrantedConsent(
  snapshot: MeetingCaptureConsentSnapshot,
  policySnapshot: MeetingCapturePolicySnapshot,
): MeetingCaptureConsentSnapshot {
  if (snapshot.action !== 'GRANTED') {
    throw new Error('ASK_EACH consent must be GRANTED');
  }
  if (!snapshot.disclosureVersion.trim()) {
    throw new Error('ASK_EACH consent requires a disclosure version');
  }
  if (!/^[0-9a-f]{64}$/.test(snapshot.disclosureSha256)) {
    throw new Error('ASK_EACH consent requires a lowercase SHA-256 disclosure hash');
  }
  if (!Number.isFinite(Date.parse(snapshot.occurredAt))) {
    throw new Error('ASK_EACH consent requires a valid occurrence timestamp');
  }
  if (
    policySnapshot.consentVersion &&
    policySnapshot.consentVersion !== snapshot.disclosureVersion
  ) {
    throw new Error('ASK_EACH consent disclosure does not match the policy version');
  }
  return { ...snapshot };
}

export function assertCaptureMembership(
  expected: CaptureMembershipIdentity,
  actual: CaptureMembershipIdentity | null | undefined,
  role: 'actor' | 'creator',
): void {
  if (
    !actual ||
    actual.organizationId !== expected.organizationId ||
    actual.userId !== expected.userId
  ) {
    throw new Error(`Meeting capture ${role} must be a member of the target organization`);
  }
}

export interface CaptureConsentTransaction<
  TTransaction,
  TReceipt extends GrantedConsentReceiptContract,
  TSession,
> {
  db: {
    transaction(callback: (tx: TTransaction) => Promise<TSession>): Promise<TSession>;
  };
  organizationId: string;
  actorUserId: string;
  actorMembership: CaptureMembershipIdentity | null | undefined;
  creatorUserId: string;
  creatorMembership: CaptureMembershipIdentity | null | undefined;
  policySnapshot: MeetingCapturePolicySnapshot;
  consentSnapshot?: MeetingCaptureConsentSnapshot;
  createConsentReceipt?: (
    tx: TTransaction,
    consent: MeetingCaptureConsentSnapshot,
  ) => Promise<TReceipt>;
  createSession: (
    tx: TTransaction,
    immutable: {
      policySnapshot: MeetingCapturePolicySnapshot;
      consentSnapshot?: MeetingCaptureConsentSnapshot;
      consentReceipt: TReceipt | null;
    },
  ) => Promise<TSession>;
}

/**
 * Persistence boundary for a capture request. ASK_EACH consent and its session
 * are written in one transaction, and immutable snapshots travel with the
 * session even if the source policy/actor is later changed or anonymized.
 */
export async function persistCaptureConsentAndSession<
  TTransaction,
  TReceipt extends GrantedConsentReceiptContract,
  TSession,
>(input: CaptureConsentTransaction<TTransaction, TReceipt, TSession>): Promise<TSession> {
  assertCaptureMembership(
    { organizationId: input.organizationId, userId: input.actorUserId },
    input.actorMembership,
    'actor',
  );
  assertCaptureMembership(
    { organizationId: input.organizationId, userId: input.creatorUserId },
    input.creatorMembership,
    'creator',
  );

  const normalizedConsent = input.consentSnapshot
    ? normalizeGrantedConsent(input.consentSnapshot, input.policySnapshot)
    : undefined;
  const asksEachTime = input.policySnapshot.mode === 'ASK_EACH';
  if (asksEachTime && (!normalizedConsent || !input.createConsentReceipt)) {
    throw new Error('ASK_EACH capture requires a consent receipt and immutable disclosure');
  }
  if (input.createConsentReceipt && !normalizedConsent) {
    throw new Error('Consent receipts require identical normalized disclosure input');
  }

  return input.db.transaction(async (tx) => {
    const consentReceipt = input.createConsentReceipt
      ? await input.createConsentReceipt(tx, normalizedConsent!)
      : null;
    if (
      consentReceipt &&
      (consentReceipt.action !== 'GRANTED' ||
        consentReceipt.disclosureVersion !== normalizedConsent!.disclosureVersion ||
        consentReceipt.disclosureSha256 !== normalizedConsent!.disclosureSha256)
    ) {
      throw new Error('Consent receipt does not match the normalized granted disclosure');
    }
    return input.createSession(tx, {
      policySnapshot: input.policySnapshot,
      consentSnapshot: normalizedConsent,
      consentReceipt,
    });
  });
}
