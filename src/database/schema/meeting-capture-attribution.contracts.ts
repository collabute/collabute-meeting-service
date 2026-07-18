import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

const PROVIDER_ID_MAX = 512;
const DISPLAY_NAME_MAX = 240;
const UTTERANCE_TEXT_MAX = 100_000;
const EXTRA_DATA_MAX_BYTES = 8_192;
const EXTRA_DATA_MAX_KEYS = 32;
const EXTRA_DATA_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const FORBIDDEN_EXTRA_DATA_KEY = /email|mail|phone|token|secret|password|url/i;
const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const URL_OR_SECRET_LIKE =
  /(?:https?:\/\/|www\.|\b(?:bearer|token|password|passcode|secret|api[_ -]?key)\b)/i;
const EXTRA_DATA_ALLOWLIST = new Set([
  'role',
  'department',
  'location',
  'participant_type',
  'guest',
  'source_label',
]);

export interface TranscriptIngestionLeaseContract {
  status: 'PENDING' | 'LEASED' | 'COMPLETED' | 'DEAD_LETTER';
  attemptCount: number;
  maxAttempts: number;
  leaseGeneration: number;
  leaseTokenSha256: string | null;
  leaseExpiresAt: Date | null;
  nextRunAt: Date | null;
  completedAt: Date | null;
  deadLetteredAt: Date | null;
  lastErrorCode: string | null;
}

/** Stable machine codes only. Never persist provider messages or payload content here. */
export const TRANSCRIPT_INGESTION_ERROR_CODES = [
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_AUTH',
  'ARTIFACT_NOT_READY',
  'PAYLOAD_INVALID',
  'LEASE_EXHAUSTED',
  'INTERNAL_RETRYABLE',
  'INTERNAL_FATAL',
] as const;

export type TranscriptIngestionErrorCode = (typeof TRANSCRIPT_INGESTION_ERROR_CODES)[number];

function isTranscriptIngestionErrorCode(value: string | null): boolean {
  return value === null || (TRANSCRIPT_INGESTION_ERROR_CODES as readonly string[]).includes(value);
}

/** Mirrors the durable job check constraint before a repository issues a CAS. */
export function assertTranscriptIngestionLease(job: TranscriptIngestionLeaseContract): void {
  const activeLease =
    job.leaseTokenSha256 !== null &&
    /^[0-9a-f]{64}$/.test(job.leaseTokenSha256) &&
    job.leaseExpiresAt instanceof Date;
  const noLease = job.leaseTokenSha256 === null && job.leaseExpiresAt === null;
  const validCounters =
    Number.isSafeInteger(job.attemptCount) &&
    Number.isSafeInteger(job.maxAttempts) &&
    Number.isSafeInteger(job.leaseGeneration) &&
    job.attemptCount >= 0 &&
    job.maxAttempts >= 1 &&
    job.maxAttempts <= 100 &&
    job.attemptCount <= job.maxAttempts &&
    job.leaseGeneration >= 0;
  const valid =
    (job.status === 'PENDING' &&
      noLease &&
      job.attemptCount < job.maxAttempts &&
      job.leaseGeneration >= 0 &&
      job.nextRunAt instanceof Date &&
      !job.completedAt &&
      !job.deadLetteredAt &&
      isTranscriptIngestionErrorCode(job.lastErrorCode)) ||
    (job.status === 'LEASED' &&
      activeLease &&
      job.leaseGeneration > 0 &&
      job.nextRunAt === null &&
      !job.completedAt &&
      !job.deadLetteredAt &&
      job.lastErrorCode === null) ||
    (job.status === 'COMPLETED' &&
      noLease &&
      job.nextRunAt === null &&
      job.completedAt instanceof Date &&
      !job.deadLetteredAt &&
      job.lastErrorCode === null) ||
    (job.status === 'DEAD_LETTER' &&
      noLease &&
      job.nextRunAt === null &&
      !job.completedAt &&
      job.deadLetteredAt instanceof Date &&
      typeof job.lastErrorCode === 'string' &&
      isTranscriptIngestionErrorCode(job.lastErrorCode));
  if (!validCounters || !valid) throw new Error('Transcript ingestion job lease is invalid');
}

export type AttributionSource =
  | 'RECALL_IDENTIFICATION'
  | 'PROVIDER_PARTICIPANT_ID'
  | 'CALENDAR_EXACT'
  | 'USER_OVERRIDE'
  | 'SPEAKER_CLUSTER'
  | 'UNKNOWN'
  | 'NONE';

export interface NormalizedRecallParticipantV111 {
  providerParticipantId: string;
  displayName: string | null;
  platform: 'GOOGLE_MEET' | 'ZOOM';
  isHost: boolean | null;
  extraData: Record<string, string | number | boolean | null> | null;
  email: string | null;
  emailSource: 'RECALL_IDENTIFICATION' | 'NONE';
}

export interface NormalizedRecallUtteranceV111 {
  providerUtteranceId: string;
  providerParticipantId: string | null;
  speakerCluster: string | null;
  text: string;
  startSeconds: number;
  endSeconds: number;
  sourceOrdinal: number;
  isFinal: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function strictKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${label} contains unsupported fields`);
}

function boundedTrimmedString(value: unknown, max: number, label: string): string {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    value.length < 1 ||
    value.length > max
  ) {
    throw new Error(`${label} is invalid`);
  }
  if (/\p{Cc}/u.test(value)) throw new Error(`${label} contains control characters`);
  return value.normalize('NFC');
}

export function normalizeNullableEmail(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 320) {
    throw new Error('Participant email is invalid');
  }
  const normalized = value.trim().normalize('NFKC').toLowerCase();
  if (
    normalized.length < 3 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ||
    /\p{Cc}/u.test(normalized)
  ) {
    throw new Error('Participant email is invalid');
  }
  return normalized;
}

export function normalizedEmailHmacSha256(
  email: string | null,
  tenantId: string,
  hmacSecret: string,
): string | null {
  const normalized = normalizeNullableEmail(email);
  if (normalized === null) return null;
  if (tenantId.length < 1 || tenantId.length > 200 || hmacSecret.length < 32) {
    throw new Error('Email HMAC context is invalid');
  }
  return createHmac('sha256', hmacSecret).update(`${tenantId}\u0000${normalized}`).digest('hex');
}

function sanitizeExtraData(
  value: unknown,
): Record<string, string | number | boolean | null> | null {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value) || Object.keys(value).length > EXTRA_DATA_MAX_KEYS) {
    throw new Error('Recall participant extra_data is invalid');
  }
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      !EXTRA_DATA_KEY.test(key) ||
      FORBIDDEN_EXTRA_DATA_KEY.test(key) ||
      !EXTRA_DATA_ALLOWLIST.has(key)
    ) {
      throw new Error('Recall participant extra_data key is not allowed');
    }
    if (
      entry !== null &&
      typeof entry !== 'string' &&
      typeof entry !== 'number' &&
      typeof entry !== 'boolean'
    ) {
      throw new Error('Recall participant extra_data value is invalid');
    }
    if (
      typeof entry === 'string' &&
      (entry.length > 1_000 ||
        /\p{Cc}/u.test(entry) ||
        EMAIL_LIKE.test(entry) ||
        URL_OR_SECRET_LIKE.test(entry))
    ) {
      throw new Error('Recall participant extra_data string is invalid');
    }
    if (typeof entry === 'number' && !Number.isFinite(entry)) {
      throw new Error('Recall participant extra_data number is invalid');
    }
    result[key] = entry;
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > EXTRA_DATA_MAX_BYTES) {
    throw new Error('Recall participant extra_data is too large');
  }
  return result;
}

export function sanitizeParticipantDisplayName(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const displayName = boundedTrimmedString(value, DISPLAY_NAME_MAX, 'Participant name');
  if (EMAIL_LIKE.test(displayName) || URL_OR_SECRET_LIKE.test(displayName)) return null;
  return displayName;
}

export function normalizeRecallParticipantV111(
  value: unknown,
  platform: 'GOOGLE_MEET' | 'ZOOM',
): NormalizedRecallParticipantV111 {
  if (!isPlainObject(value)) throw new Error('Recall participant must be an object');
  strictKeys(value, ['id', 'name', 'is_host', 'extra_data', 'email'], 'Recall participant');
  const email = normalizeNullableEmail(value.email);
  return {
    providerParticipantId: boundedTrimmedString(value.id, PROVIDER_ID_MAX, 'Participant ID'),
    displayName: sanitizeParticipantDisplayName(value.name),
    platform,
    isHost:
      value.is_host === null || value.is_host === undefined
        ? null
        : typeof value.is_host === 'boolean'
          ? value.is_host
          : (() => {
              throw new Error('Participant host flag is invalid');
            })(),
    extraData: sanitizeExtraData(value.extra_data),
    email,
    emailSource: email ? 'RECALL_IDENTIFICATION' : 'NONE',
  };
}

export function normalizeRecallUtteranceV111(value: unknown): NormalizedRecallUtteranceV111 {
  if (!isPlainObject(value)) throw new Error('Recall utterance must be an object');
  strictKeys(
    value,
    [
      'id',
      'participant_id',
      'speaker_cluster',
      'text',
      'start_timestamp',
      'end_timestamp',
      'source_ordinal',
      'is_final',
    ],
    'Recall utterance',
  );
  const start = value.start_timestamp;
  const end = value.end_timestamp;
  const ordinal = value.source_ordinal;
  if (
    typeof start !== 'number' ||
    !Number.isFinite(start) ||
    start < 0 ||
    typeof end !== 'number' ||
    !Number.isFinite(end) ||
    end < start ||
    !Number.isSafeInteger(ordinal) ||
    Number(ordinal) < 0
  ) {
    throw new Error('Recall utterance timing or ordinal is invalid');
  }
  const text = boundedTrimmedString(value.text, UTTERANCE_TEXT_MAX, 'Utterance text');
  const participantId =
    value.participant_id === null || value.participant_id === undefined
      ? null
      : boundedTrimmedString(value.participant_id, PROVIDER_ID_MAX, 'Utterance participant ID');
  const cluster =
    value.speaker_cluster === null || value.speaker_cluster === undefined
      ? null
      : boundedTrimmedString(value.speaker_cluster, 200, 'Utterance speaker cluster');
  if (!participantId && !cluster) throw new Error('Recall utterance has no speaker identity');
  if (typeof value.is_final !== 'boolean') throw new Error('Utterance finality is invalid');
  return {
    providerUtteranceId: boundedTrimmedString(value.id, PROVIDER_ID_MAX, 'Utterance ID'),
    providerParticipantId: participantId,
    speakerCluster: cluster,
    text,
    startSeconds: start,
    endSeconds: end,
    sourceOrdinal: Number(ordinal),
    isFinal: value.is_final,
  };
}

export function exactUniqueCalendarEmailMatch<T extends { normalizedEmailHmacSha256: string }>(
  participantEmailHmac: string | null,
  candidates: readonly T[],
): T | null {
  if (participantEmailHmac === null) return null;
  if (!/^[0-9a-f]{64}$/.test(participantEmailHmac)) throw new Error('Email HMAC is invalid');
  const exact = candidates.filter(
    (candidate) => candidate.normalizedEmailHmacSha256 === participantEmailHmac,
  );
  return exact.length === 1 ? exact[0] : null;
}

export function calendarExactMatchEvidence<
  T extends {
    organizationId: string;
    userId: string;
    membershipId: string;
    normalizedEmailHmacSha256: string;
  },
>(
  participantEmailHmac: string,
  candidates: readonly T[],
): { candidate: T; evidenceSha256: string } | null {
  const candidate = exactUniqueCalendarEmailMatch(participantEmailHmac, candidates);
  if (!candidate) return null;
  return {
    candidate,
    evidenceSha256: createHash('sha256')
      .update(
        [
          candidate.organizationId,
          candidate.userId,
          candidate.membershipId,
          participantEmailHmac,
        ].join('\u0000'),
      )
      .digest('hex'),
  };
}

export function deterministicUnknownParticipant(input: {
  organizationId: string;
  provider: string;
  providerRecordingId: string;
  speakerCluster: string;
}): { providerParticipantId: string; displayName: 'Unknown speaker'; source: 'UNKNOWN' } {
  const values = [
    input.organizationId,
    input.provider,
    input.providerRecordingId,
    input.speakerCluster,
  ];
  if (values.some((value) => !value || value.length > PROVIDER_ID_MAX)) {
    throw new Error('Unknown participant identity is invalid');
  }
  const digest = createHash('sha256').update(values.join('\u0000')).digest('hex');
  return {
    providerParticipantId: `unknown_${digest}`,
    displayName: 'Unknown speaker',
    source: 'UNKNOWN',
  };
}

export function captureSegmentLineageKey(input: {
  providerRecordingId: string;
  providerTranscriptId: string;
  providerUtteranceId: string;
  sourceOrdinal: number;
}): string {
  if (
    !input.providerRecordingId ||
    !input.providerTranscriptId ||
    !input.providerUtteranceId ||
    !Number.isSafeInteger(input.sourceOrdinal) ||
    input.sourceOrdinal < 0
  ) {
    throw new Error('Segment lineage input is invalid');
  }
  return createHash('sha256')
    .update(
      [
        input.providerRecordingId,
        input.providerTranscriptId,
        input.providerUtteranceId,
        String(input.sourceOrdinal),
      ].join('\u0000'),
    )
    .digest('hex');
}

export interface ParticipantEmailEncryptionContext {
  organizationId: string;
  provider: string;
  providerRecordingId: string;
  providerParticipantId: string;
}

function participantEmailAad(
  context: ParticipantEmailEncryptionContext,
  keyVersion: number,
): Buffer {
  const values = [
    context.organizationId,
    context.provider,
    context.providerRecordingId,
    context.providerParticipantId,
  ];
  if (values.some((value) => !value || value.length > PROVIDER_ID_MAX)) {
    throw new Error('Participant email encryption context is invalid');
  }
  return Buffer.from([...values, String(keyVersion)].join('\u0000'), 'utf8');
}

function assertAes256Key(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('Participant email encryption key must be 32 bytes');
  }
}

export function encryptParticipantEmail(input: {
  email: string;
  keyVersion: number;
  key: Buffer;
  context: ParticipantEmailEncryptionContext;
}): string {
  return encryptParticipantEmailWithRandomSource(input, randomBytes);
}

function encryptParticipantEmailWithRandomSource(
  input: {
    email: string;
    keyVersion: number;
    key: Buffer;
    context: ParticipantEmailEncryptionContext;
  },
  nonceSource: (size: number) => Buffer,
): string {
  const email = normalizeNullableEmail(input.email);
  if (!email) throw new Error('Participant email is required for encryption');
  if (!Number.isSafeInteger(input.keyVersion) || input.keyVersion < 1) {
    throw new Error('Participant email key version is invalid');
  }
  assertAes256Key(input.key);
  const nonce = nonceSource(12);
  if (!Buffer.isBuffer(nonce) || nonce.length !== 12) {
    throw new Error('Participant email nonce must be 12 bytes');
  }
  const cipher = createCipheriv('aes-256-gcm', input.key, nonce);
  cipher.setAAD(participantEmailAad(input.context, input.keyVersion));
  const ciphertext = Buffer.concat([cipher.update(email, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    'aead1',
    String(input.keyVersion),
    nonce.toString('base64url'),
    ciphertext.toString('base64url'),
    tag.toString('base64url'),
  ].join('.');
}

/** Test-only deterministic nonce injection. Production callers use encryptParticipantEmail. */
export function createParticipantEmailCryptoForTest(nonceSource: (size: number) => Buffer): {
  encrypt: typeof encryptParticipantEmail;
} {
  return {
    encrypt: (input) => encryptParticipantEmailWithRandomSource(input, nonceSource),
  };
}

export function decryptParticipantEmail(input: {
  envelope: string;
  keyVersion: number;
  key: Buffer;
  context: ParticipantEmailEncryptionContext;
}): string {
  assertAes256Key(input.key);
  const parts = input.envelope.split('.');
  if (
    parts.length !== 5 ||
    parts[0] !== 'aead1' ||
    parts[1] !== String(input.keyVersion) ||
    !/^[A-Za-z0-9_-]{16}$/.test(parts[2]) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[3]) ||
    !/^[A-Za-z0-9_-]{22}$/.test(parts[4])
  ) {
    throw new Error('Participant email envelope is invalid');
  }
  try {
    const nonce = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const tag = Buffer.from(parts[4], 'base64url');
    if (nonce.length !== 12 || ciphertext.length < 1 || tag.length !== 16) {
      throw new Error('invalid envelope lengths');
    }
    const decipher = createDecipheriv('aes-256-gcm', input.key, nonce);
    decipher.setAAD(participantEmailAad(input.context, input.keyVersion));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8',
    );
    const normalized = normalizeNullableEmail(plaintext);
    if (!normalized || normalized !== plaintext) throw new Error('invalid normalized plaintext');
    return normalized;
  } catch {
    throw new Error('Participant email envelope authentication failed');
  }
}

export function rotateParticipantEmailEncryption(input: {
  envelope: string;
  currentKeyVersion: number;
  currentKey: Buffer;
  nextKeyVersion: number;
  nextKey: Buffer;
  context: ParticipantEmailEncryptionContext;
}): string {
  if (input.nextKeyVersion <= input.currentKeyVersion) {
    throw new Error('Participant email key rotation must advance version');
  }
  const email = decryptParticipantEmail({
    envelope: input.envelope,
    keyVersion: input.currentKeyVersion,
    key: input.currentKey,
    context: input.context,
  });
  return encryptParticipantEmail({
    email,
    keyVersion: input.nextKeyVersion,
    key: input.nextKey,
    context: input.context,
  });
}

export function transcriptContentSha256(content: string): string {
  if (typeof content !== 'string' || content.length < 1 || content.length > 100_000_000) {
    throw new Error('Transcript content is invalid');
  }
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function assertFinalizedRecallSegmentAttribution(segment: {
  source: 'RECALL_CANONICAL' | 'LEGACY' | 'LIVE_STT' | 'UPLOAD';
  isFinal: boolean;
  captureTranscriptRevisionId: string | null;
  providerCaptureParticipantId: string | null;
  effectiveCaptureParticipantId: string | null;
  lineageKeySha256: string | null;
  sourceOrdinal: number | null;
}): void {
  if (segment.source !== 'RECALL_CANONICAL' || !segment.isFinal) return;
  if (
    !segment.captureTranscriptRevisionId ||
    !segment.providerCaptureParticipantId ||
    !segment.effectiveCaptureParticipantId ||
    !segment.lineageKeySha256 ||
    !/^[0-9a-f]{64}$/.test(segment.lineageKeySha256) ||
    !Number.isSafeInteger(segment.sourceOrdinal) ||
    Number(segment.sourceOrdinal) < 0
  ) {
    throw new Error('Finalized Recall segment requires complete participant attribution');
  }
}

export interface ParticipantIdentityContract {
  displayName: string | null;
  emailEncrypted: string | null;
  emailEncryptionKeyVersion: number | null;
  normalizedEmailHmacSha256: string | null;
  matchedUserId: string | null;
  matchedMembershipId: string | null;
  emailSource: 'RECALL_IDENTIFICATION' | 'CALENDAR_EXACT' | 'USER_OVERRIDE' | 'NONE';
  emailConfidence: number | null;
  emailVerifiedAt: Date | null;
  emailMatchEvidenceSha256: string | null;
  isUnknown: boolean;
  version: number;
}

export function participantIdentityFingerprint(identity: ParticipantIdentityContract): string {
  const values: Array<string | number | boolean | null> = [
    identity.displayName,
    identity.emailEncrypted,
    identity.emailEncryptionKeyVersion,
    identity.normalizedEmailHmacSha256,
    identity.matchedUserId,
    identity.matchedMembershipId,
    identity.emailSource,
    identity.emailConfidence,
    identity.emailVerifiedAt?.getTime() ?? null,
    identity.emailMatchEvidenceSha256,
    identity.isUnknown,
    identity.version,
  ];
  const canonical = values
    .map((value) => {
      if (value === null) return '-';
      const text = String(value);
      return `${Buffer.byteLength(text, 'utf8')}:${text}`;
    })
    .join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

export function correctParticipantIdentity(
  current: ParticipantIdentityContract,
  input: {
    expectedVersion: number;
    displayName: string | null;
    emailEncrypted: string | null;
    emailEncryptionKeyVersion: number | null;
    normalizedEmailHmacSha256: string | null;
    matchedUserId: string | null;
    matchedMembershipId: string | null;
    emailSource: 'CALENDAR_EXACT' | 'USER_OVERRIDE' | 'NONE';
    emailConfidence: number | null;
    emailVerifiedAt: Date | null;
    emailMatchEvidenceSha256: string | null;
    reason: string;
  },
): ParticipantIdentityContract {
  if (current.version !== input.expectedVersion)
    throw new Error('Participant identity CAS is stale');
  const displayName = sanitizeParticipantDisplayName(input.displayName);
  const envelopeVersion = input.emailEncrypted?.split('.')[1];
  const noneTuple =
    input.emailEncrypted === null &&
    input.emailEncryptionKeyVersion === null &&
    input.normalizedEmailHmacSha256 === null &&
    input.emailConfidence === null &&
    input.emailVerifiedAt === null &&
    input.emailMatchEvidenceSha256 === null;
  const calendarTuple =
    input.emailEncrypted !== null &&
    input.emailEncryptionKeyVersion !== null &&
    input.normalizedEmailHmacSha256 !== null &&
    input.emailConfidence === 1 &&
    input.emailVerifiedAt instanceof Date &&
    input.emailMatchEvidenceSha256 !== null &&
    /^[0-9a-f]{64}$/.test(input.emailMatchEvidenceSha256) &&
    input.matchedUserId !== null &&
    input.matchedMembershipId !== null;
  const overrideTuple =
    input.emailEncrypted !== null &&
    input.emailEncryptionKeyVersion !== null &&
    input.normalizedEmailHmacSha256 !== null &&
    input.emailConfidence === 1 &&
    input.emailVerifiedAt instanceof Date &&
    input.emailMatchEvidenceSha256 === null;
  if (
    (input.emailEncrypted !== null &&
      !/^aead1\.[1-9][0-9]*\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/.test(
        input.emailEncrypted,
      )) ||
    (input.normalizedEmailHmacSha256 !== null &&
      !/^[0-9a-f]{64}$/.test(input.normalizedEmailHmacSha256)) ||
    (input.matchedUserId === null) !== (input.matchedMembershipId === null) ||
    (input.emailSource === 'NONE') !== (input.normalizedEmailHmacSha256 === null) ||
    (input.emailSource === 'NONE') !== (input.emailConfidence === null) ||
    (input.emailSource === 'NONE') !== (input.emailEncrypted === null) ||
    (input.emailSource === 'NONE') !== (input.emailEncryptionKeyVersion === null) ||
    (input.emailEncrypted !== null &&
      envelopeVersion !== String(input.emailEncryptionKeyVersion)) ||
    (input.emailSource === 'NONE' && !noneTuple) ||
    (input.emailSource === 'CALENDAR_EXACT' && (!calendarTuple || current.isUnknown)) ||
    (input.emailSource === 'USER_OVERRIDE' && !overrideTuple) ||
    (input.emailConfidence !== null &&
      (!Number.isFinite(input.emailConfidence) ||
        input.emailConfidence < 0 ||
        input.emailConfidence > 1)) ||
    input.reason !== input.reason.trim() ||
    input.reason.length < 3 ||
    input.reason.length > 500 ||
    /\p{Cc}/u.test(input.reason) ||
    EMAIL_LIKE.test(input.reason)
  ) {
    throw new Error('Participant identity correction is invalid');
  }
  return {
    displayName,
    emailEncrypted: input.emailEncrypted,
    emailEncryptionKeyVersion: input.emailEncryptionKeyVersion,
    normalizedEmailHmacSha256: input.normalizedEmailHmacSha256,
    matchedUserId: input.matchedUserId,
    matchedMembershipId: input.matchedMembershipId,
    emailSource: input.emailSource,
    emailConfidence: input.emailConfidence,
    emailVerifiedAt: input.emailVerifiedAt,
    emailMatchEvidenceSha256: input.emailMatchEvidenceSha256,
    isUnknown: current.isUnknown,
    version: current.version + 1,
  };
}

export interface EffectiveAttribution {
  participantId: string;
  source: Exclude<AttributionSource, 'NONE'>;
  confidence: number;
  version: number;
}

export function correctEffectiveAttribution(
  current: EffectiveAttribution,
  input: {
    expectedVersion: number;
    participantId: string;
    source: 'CALENDAR_EXACT' | 'USER_OVERRIDE' | 'UNKNOWN';
    confidence: number;
    reason: string;
  },
): EffectiveAttribution {
  if (current.version !== input.expectedVersion) throw new Error('Attribution CAS is stale');
  if (
    !input.participantId ||
    input.participantId.length > 200 ||
    !Number.isFinite(input.confidence) ||
    input.confidence < 0 ||
    input.confidence > 1 ||
    input.reason !== input.reason.trim() ||
    input.reason.length < 3 ||
    input.reason.length > 500 ||
    /\p{Cc}/u.test(input.reason) ||
    EMAIL_LIKE.test(input.reason)
  ) {
    throw new Error('Attribution correction is invalid');
  }
  return {
    participantId: input.participantId,
    source: input.source,
    confidence: input.confidence,
    version: current.version + 1,
  };
}

export function buildSegmentAttributionCorrectionTransaction(input: {
  segmentId: string;
  organizationId: string;
  captureSessionId: string;
  captureAttemptId: string;
  providerRecordingId: string;
  current: EffectiveAttribution;
  correction: Parameters<typeof correctEffectiveAttribution>[1];
  actorUserIdSnapshot: string;
  actorMembershipIdSnapshot: string;
  auditId: string;
}): {
  expectedVersion: number;
  update: EffectiveAttribution;
  audit: Record<string, string | number | null>;
} {
  const identifiers = [
    input.segmentId,
    input.organizationId,
    input.captureSessionId,
    input.captureAttemptId,
    input.providerRecordingId,
    input.actorUserIdSnapshot,
    input.actorMembershipIdSnapshot,
    input.auditId,
  ];
  if (identifiers.some((value) => !value || value.length > 512)) {
    throw new Error('Segment correction transaction identity is invalid');
  }
  const update = correctEffectiveAttribution(input.current, input.correction);
  return {
    expectedVersion: input.current.version,
    update,
    audit: {
      id: input.auditId,
      organizationId: input.organizationId,
      captureSessionId: input.captureSessionId,
      captureAttemptId: input.captureAttemptId,
      providerRecordingId: input.providerRecordingId,
      segmentId: input.segmentId,
      actorUserIdSnapshot: input.actorUserIdSnapshot,
      actorMembershipIdSnapshot: input.actorMembershipIdSnapshot,
      expectedVersion: input.current.version,
      resultingVersion: update.version,
      beforeParticipantId: input.current.participantId,
      afterParticipantId: update.participantId,
      beforeSource: input.current.source,
      afterSource: update.source,
      beforeConfidence: input.current.confidence,
      afterConfidence: update.confidence,
      reason: input.correction.reason,
    },
  };
}

export function buildParticipantIdentityCorrectionTransaction(input: {
  participantId: string;
  organizationId: string;
  captureSessionId: string;
  captureAttemptId: string;
  providerRecordingId: string;
  current: ParticipantIdentityContract;
  correction: Parameters<typeof correctParticipantIdentity>[1];
  calendarCandidates?: ReadonlyArray<{
    organizationId: string;
    userId: string;
    membershipId: string;
    normalizedEmailHmacSha256: string;
  }>;
  actorUserIdSnapshot: string;
  actorMembershipIdSnapshot: string;
  auditId: string;
}): {
  expectedVersion: number;
  update: ParticipantIdentityContract;
  audit: Record<string, string | number | null>;
} {
  if (input.correction.emailSource === 'CALENDAR_EXACT') {
    const evidence = calendarExactMatchEvidence(
      input.correction.normalizedEmailHmacSha256 ?? '',
      input.calendarCandidates ?? [],
    );
    if (
      !evidence ||
      evidence.candidate.organizationId !== input.organizationId ||
      evidence.candidate.userId !== input.correction.matchedUserId ||
      evidence.candidate.membershipId !== input.correction.matchedMembershipId ||
      evidence.evidenceSha256 !== input.correction.emailMatchEvidenceSha256
    ) {
      throw new Error('Calendar exact correction lacks unique match evidence');
    }
  }
  const update = correctParticipantIdentity(input.current, input.correction);
  return {
    expectedVersion: input.current.version,
    update,
    audit: {
      id: input.auditId,
      organizationId: input.organizationId,
      sessionId: input.captureSessionId,
      attemptId: input.captureAttemptId,
      providerRecordingId: input.providerRecordingId,
      participantId: input.participantId,
      actorUserIdSnapshot: input.actorUserIdSnapshot,
      actorMembershipIdSnapshot: input.actorMembershipIdSnapshot,
      expectedVersion: input.current.version,
      resultingVersion: update.version,
      beforeIdentityFingerprintSha256: participantIdentityFingerprint(input.current),
      afterIdentityFingerprintSha256: participantIdentityFingerprint(update),
      beforeEmailHmacSha256: input.current.normalizedEmailHmacSha256,
      afterEmailHmacSha256: update.normalizedEmailHmacSha256,
      beforeMatchedUserId: input.current.matchedUserId,
      afterMatchedUserId: update.matchedUserId,
      beforeMatchedMembershipId: input.current.matchedMembershipId,
      afterMatchedMembershipId: update.matchedMembershipId,
      beforeEmailSource: input.current.emailSource,
      afterEmailSource: update.emailSource,
      beforeEmailConfidence: input.current.emailConfidence,
      afterEmailConfidence: update.emailConfidence,
      beforeEmailVerifiedAt: input.current.emailVerifiedAt?.toISOString() ?? null,
      afterEmailVerifiedAt: update.emailVerifiedAt?.toISOString() ?? null,
      beforeEmailMatchEvidenceSha256: input.current.emailMatchEvidenceSha256,
      afterEmailMatchEvidenceSha256: update.emailMatchEvidenceSha256,
      attributionSource: update.emailSource,
      reason: input.correction.reason,
    },
  };
}

export type TranscriptRevisionStatus =
  | 'PENDING'
  | 'DOWNLOADED'
  | 'PARSED'
  | 'CANONICAL'
  | 'SUPERSEDED'
  | 'FAILED';

export interface TranscriptRevisionContract {
  status: TranscriptRevisionStatus;
  providerRevision: number;
  contentSha256: string | null;
  artifactId: string | null;
  requestedAt: Date;
  downloadedAt: Date | null;
  parsedAt: Date | null;
  canonicalAt: Date | null;
  supersededAt: Date | null;
  failedAt: Date | null;
  failureCode: string | null;
}

export function transitionTranscriptRevision(
  current: TranscriptRevisionContract,
  input:
    | { to: 'DOWNLOADED'; at: Date; contentSha256: string; artifactId: string }
    | { to: 'PARSED'; at: Date }
    | { to: 'FAILED'; at: Date; failureCode: string },
): TranscriptRevisionContract {
  const allowed =
    (current.status === 'PENDING' && (input.to === 'DOWNLOADED' || input.to === 'FAILED')) ||
    (current.status === 'DOWNLOADED' && (input.to === 'PARSED' || input.to === 'FAILED')) ||
    (current.status === 'PARSED' && input.to === 'FAILED');
  if (!allowed || !(input.at instanceof Date) || !Number.isFinite(input.at.getTime())) {
    throw new Error('Transcript revision transition is invalid');
  }
  const lowerBound = current.parsedAt ?? current.downloadedAt ?? current.requestedAt;
  if (input.at < lowerBound) throw new Error('Transcript revision timestamp is stale');
  if (input.to === 'DOWNLOADED') {
    if (!/^[0-9a-f]{64}$/.test(input.contentSha256) || !input.artifactId) {
      throw new Error('Downloaded transcript revision is invalid');
    }
    return {
      ...current,
      status: 'DOWNLOADED',
      contentSha256: input.contentSha256,
      artifactId: input.artifactId,
      downloadedAt: new Date(input.at),
    };
  }
  if (input.to === 'PARSED') {
    if (!current.downloadedAt || !current.contentSha256 || !current.artifactId) {
      throw new Error('Parsed transcript revision is invalid');
    }
    return { ...current, status: 'PARSED', parsedAt: new Date(input.at) };
  }
  if (
    input.failureCode !== input.failureCode.trim() ||
    input.failureCode.length < 1 ||
    input.failureCode.length > 120
  ) {
    throw new Error('Transcript failure code is invalid');
  }
  return {
    ...current,
    status: 'FAILED',
    failedAt: new Date(input.at),
    failureCode: input.failureCode,
  };
}

export function promoteCanonicalTranscriptRevision(
  candidate: TranscriptRevisionContract,
  currentCanonical: TranscriptRevisionContract | null,
  at: Date,
): { candidate: TranscriptRevisionContract; superseded: TranscriptRevisionContract | null } {
  if (
    candidate.status !== 'PARSED' ||
    !candidate.contentSha256 ||
    !candidate.artifactId ||
    !(at instanceof Date) ||
    !Number.isFinite(at.getTime()) ||
    !candidate.parsedAt ||
    at < candidate.parsedAt
  ) {
    throw new Error('Transcript revision is not promotable');
  }
  if (
    currentCanonical &&
    (currentCanonical.status !== 'CANONICAL' ||
      !currentCanonical.canonicalAt ||
      at < currentCanonical.canonicalAt ||
      candidate.providerRevision <= currentCanonical.providerRevision)
  ) {
    throw new Error('Late transcript revision cannot become canonical');
  }
  return {
    candidate: { ...candidate, status: 'CANONICAL', canonicalAt: new Date(at) },
    superseded: currentCanonical
      ? {
          ...currentCanonical,
          status: 'SUPERSEDED',
          canonicalAt: null,
          supersededAt: new Date(at),
        }
      : null,
  };
}

export function resolveTranscriptRevisionReplay<
  T extends {
    providerRevision: number;
    contentSha256: string | null;
  },
>(
  existing: T | null,
  incoming: { providerRevision: number; contentSha256: string | null },
): T | null {
  if (!existing) return null;
  if (
    existing.providerRevision !== incoming.providerRevision ||
    existing.contentSha256 !== incoming.contentSha256
  ) {
    throw new Error('Transcript revision replay conflicts');
  }
  return existing;
}

export function assertParticipantProviderIdentityImmutable(
  before: {
    organizationId: string;
    sessionId: string;
    attemptId: string;
    provider: string;
    providerRecordingId: string;
    providerParticipantId: string;
    isUnknown: boolean;
  },
  after: typeof before,
): void {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error('Participant provider identity is immutable');
  }
}

export function assertSegmentProviderAttributionImmutable(
  before: {
    captureTranscriptRevisionId: string;
    captureAttemptId: string;
    providerRecordingId: string;
    lineageKeySha256: string;
    sourceOrdinal: number;
    providerCaptureParticipantId: string;
    providerAttributionSource: AttributionSource;
    providerAttributionConfidence: number;
  },
  after: typeof before,
): void {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error('Segment provider attribution is immutable');
  }
}

export function purgeCaptureParticipantPii<
  T extends {
    emailEncrypted: string | null;
    emailEncryptionKeyVersion: number | null;
    normalizedEmailHmacSha256: string | null;
    emailSource: 'RECALL_IDENTIFICATION' | 'CALENDAR_EXACT' | 'USER_OVERRIDE' | 'NONE';
    emailConfidence: number | null;
    emailVerifiedAt: Date | null;
    emailMatchEvidenceSha256?: string | null;
    displayName?: string | null;
    extraData: Record<string, unknown> | null;
    piiPurgedAt: Date | null;
    piiRetentionExpiresAt?: Date | null;
  },
>(participant: T, now: Date): T {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('PII purge time is invalid');
  }
  if (
    participant.piiRetentionExpiresAt instanceof Date &&
    participant.piiRetentionExpiresAt > now
  ) {
    throw new Error('PII retention window has not elapsed');
  }
  return {
    ...participant,
    emailEncrypted: null,
    emailEncryptionKeyVersion: null,
    normalizedEmailHmacSha256: null,
    emailSource: 'NONE',
    emailConfidence: null,
    emailVerifiedAt: null,
    emailMatchEvidenceSha256: null,
    displayName: null,
    matchedUserId: null,
    matchedMembershipId: null,
    extraData: null,
    piiPurgedAt: new Date(now),
  };
}

export function publicCaptureParticipantProjection(participant: {
  id: string;
  displayName: string | null;
  platform: 'GOOGLE_MEET' | 'ZOOM';
  isHost: boolean | null;
}): {
  id: string;
  displayName: string | null;
  platform: 'GOOGLE_MEET' | 'ZOOM';
  isHost: boolean | null;
} {
  return {
    id: participant.id,
    displayName: sanitizeParticipantDisplayName(participant.displayName),
    platform: participant.platform,
    isHost: participant.isHost,
  };
}
