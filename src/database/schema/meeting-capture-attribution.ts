import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { members, organizations } from './auth';
import {
  meetingCaptureAttributionSourceEnum,
  meetingCaptureParticipantEmailSourceEnum,
  meetingCaptureParticipantEventTypeEnum,
  meetingCapturePlatformEnum,
  meetingCaptureTranscriptIngestionJobStatusEnum,
  meetingCaptureTranscriptReindexEventStatusEnum,
  meetingCaptureTranscriptRevisionStatusEnum,
} from './enums';
import {
  meetingCaptureArtifacts,
  meetingCaptureAttempts,
  meetingCaptureSessions,
} from './meeting-capture';
import { meetings } from './meetings';
import { createId } from './utils';

export type CaptureParticipantExtraData = Record<string, string | number | boolean | null>;

/**
 * Gateway-owned durable lease row. A worker claims a PENDING job by atomically
 * setting LEASED, increasing leaseGeneration, and storing only a token hash.
 * Expired leases are eligible for a new generation; terminal rows never lease.
 */
export const meetingCaptureTranscriptIngestionJobs = pgTable(
  'meeting_capture_transcript_ingestion_jobs',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    artifactId: text('artifact_id').notNull(),
    providerRecordingId: text('provider_recording_id').notNull(),
    status: meetingCaptureTranscriptIngestionJobStatusEnum('status').notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(10),
    leaseGeneration: integer('lease_generation').notNull().default(0),
    leaseTokenSha256: text('lease_token_sha256'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    artifactTenantUidx: uniqueIndex('capture_transcript_ingestion_jobs_artifact_uidx').on(
      table.organizationId,
      table.artifactId,
    ),
    workerReadyIdx: index('capture_transcript_ingestion_jobs_worker_ready_idx')
      .on(table.status, table.nextRunAt)
      .where(sql`${table.status} = 'PENDING'`),
    leaseRecoveryIdx: index('capture_transcript_ingestion_jobs_lease_recovery_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.status} = 'LEASED'`),
    sessionStatusIdx: index('capture_transcript_ingestion_jobs_session_status_idx').on(
      table.organizationId,
      table.sessionId,
      table.status,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_transcript_ingestion_jobs_session_tenant_fk',
    }).onDelete('cascade'),
    attemptSessionTenantFk: foreignKey({
      columns: [table.attemptId, table.organizationId, table.sessionId],
      foreignColumns: [
        meetingCaptureAttempts.id,
        meetingCaptureAttempts.organizationId,
        meetingCaptureAttempts.sessionId,
      ],
      name: 'capture_transcript_ingestion_jobs_attempt_session_tenant_fk',
    }).onDelete('cascade'),
    artifactTenantFk: foreignKey({
      columns: [
        table.artifactId,
        table.organizationId,
        table.sessionId,
        table.attemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureArtifacts.id,
        meetingCaptureArtifacts.organizationId,
        meetingCaptureArtifacts.sessionId,
        meetingCaptureArtifacts.attemptId,
        meetingCaptureArtifacts.providerRecordingId,
      ],
      name: 'capture_transcript_ingestion_jobs_artifact_tenant_fk',
    }).onDelete('cascade'),
    attemptsCheck: check(
      'capture_transcript_ingestion_jobs_attempts_check',
      sql`${table.attemptCount} >= 0 and ${table.maxAttempts} between 1 and 100 and ${table.attemptCount} <= ${table.maxAttempts}`,
    ),
    leaseGenerationCheck: check(
      'capture_transcript_ingestion_jobs_lease_generation_check',
      sql`${table.leaseGeneration} >= 0`,
    ),
    stateCheck: check(
      'capture_transcript_ingestion_jobs_state_check',
      sql`(${table.status} = 'PENDING' and ${table.attemptCount} < ${table.maxAttempts} and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is not null and ${table.completedAt} is null and ${table.deadLetteredAt} is null) or (${table.status} = 'LEASED' and ${table.leaseGeneration} > 0 and ${table.leaseTokenSha256} ~ '^[0-9a-f]{64}$' and ${table.leaseExpiresAt} is not null and ${table.leaseExpiresAt} > ${table.updatedAt} and ${table.nextRunAt} is null and ${table.completedAt} is null and ${table.deadLetteredAt} is null and ${table.lastErrorCode} is null) or (${table.status} = 'COMPLETED' and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is null and ${table.completedAt} is not null and ${table.deadLetteredAt} is null and ${table.lastErrorCode} is null) or (${table.status} = 'DEAD_LETTER' and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is null and ${table.completedAt} is null and ${table.deadLetteredAt} is not null and ${table.lastErrorCode} is not null)`,
    ),
    errorCodeCheck: check(
      'capture_transcript_ingestion_jobs_error_code_check',
      sql`${table.lastErrorCode} is null or ${table.lastErrorCode} in ('PROVIDER_RATE_LIMIT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_AUTH', 'ARTIFACT_NOT_READY', 'PAYLOAD_INVALID', 'LEASE_EXHAUSTED', 'INTERNAL_RETRYABLE', 'INTERNAL_FATAL')`,
    ),
  }),
);

/** Opaque canonical-promotion outbox. Transcript content and PII never enter this queue. */
export const meetingCaptureTranscriptReindexEvents = pgTable(
  'meeting_capture_transcript_reindex_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    meetingId: text('meeting_id').notNull(),
    revisionId: text('revision_id').notNull(),
    status: meetingCaptureTranscriptReindexEventStatusEnum('status').notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(10),
    leaseGeneration: integer('lease_generation').notNull().default(0),
    leaseTokenSha256: text('lease_token_sha256'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    revisionUidx: uniqueIndex('capture_reindex_events_revision_uidx').on(table.organizationId, table.revisionId),
    readyIdx: index('capture_reindex_events_ready_idx').on(table.status, table.nextRunAt).where(sql`${table.status} = 'PENDING'`),
    leaseIdx: index('capture_reindex_events_lease_idx').on(table.leaseExpiresAt).where(sql`${table.status} = 'LEASED'`),
    sessionTenantFk: foreignKey({ columns: [table.sessionId, table.organizationId], foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId], name: 'capture_reindex_events_session_tenant_fk' }).onDelete('cascade'),
    meetingTenantFk: foreignKey({ columns: [table.meetingId, table.organizationId], foreignColumns: [meetings.id, meetings.organizationId], name: 'capture_reindex_events_meeting_tenant_fk' }).onDelete('cascade'),
    revisionTenantFk: foreignKey({ columns: [table.revisionId, table.organizationId, table.sessionId], foreignColumns: [meetingCaptureTranscriptRevisions.id, meetingCaptureTranscriptRevisions.organizationId, meetingCaptureTranscriptRevisions.sessionId], name: 'capture_reindex_events_revision_tenant_fk' }).onDelete('cascade'),
    stateCheck: check('capture_reindex_events_state_check', sql`(${table.status} = 'PENDING' and ${table.attemptCount} < ${table.maxAttempts} and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is not null and ${table.completedAt} is null and ${table.deadLetteredAt} is null and (${table.lastErrorCode} is null or ${table.lastErrorCode} = 'REINDEX_FAILED')) or (${table.status} = 'LEASED' and ${table.leaseGeneration} > 0 and ${table.attemptCount} between 1 and ${table.maxAttempts} and ${table.leaseTokenSha256} ~ '^[0-9a-f]{64}$' and ${table.leaseExpiresAt} is not null and ${table.leaseExpiresAt} > ${table.updatedAt} and ${table.nextRunAt} is null and ${table.completedAt} is null and ${table.deadLetteredAt} is null and ${table.lastErrorCode} is null) or (${table.status} = 'COMPLETED' and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is null and ${table.completedAt} is not null and ${table.deadLetteredAt} is null and ${table.lastErrorCode} is null) or (${table.status} = 'DEAD_LETTER' and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is null and ${table.completedAt} is null and ${table.deadLetteredAt} is not null and ${table.lastErrorCode} in ('REINDEX_FAILED', 'LEASE_EXHAUSTED'))`),
  }),
);

/**
 * A provider participant is scoped to one tenant + provider recording. A user
 * appearing from two devices remains two rows even when the email is equal.
 * Raw normalized email is never stored: equality uses a tenant-keyed HMAC.
 */
export const meetingCaptureParticipants = pgTable(
  'meeting_capture_participants',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    provider: text('provider').notNull(),
    providerRecordingId: text('provider_recording_id').notNull(),
    providerParticipantId: text('provider_participant_id').notNull(),
    isUnknown: boolean('is_unknown').notNull().default(false),
    displayName: text('display_name'),
    platform: meetingCapturePlatformEnum('platform').notNull(),
    isHost: boolean('is_host'),
    extraData: jsonb('extra_data').$type<CaptureParticipantExtraData>(),
    emailEncrypted: text('email_encrypted'),
    emailEncryptionKeyVersion: integer('email_encryption_key_version'),
    normalizedEmailHmacSha256: text('normalized_email_hmac_sha256'),
    emailSource: meetingCaptureParticipantEmailSourceEnum('email_source').notNull().default('NONE'),
    emailConfidence: real('email_confidence'),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    emailMatchEvidenceSha256: text('email_match_evidence_sha256'),
    matchedUserId: text('matched_user_id'),
    matchedMembershipId: text('matched_membership_id'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    providerRevision: integer('provider_revision').notNull().default(0),
    version: integer('version').notNull().default(1),
    piiRetentionExpiresAt: timestamp('pii_retention_expires_at', { withTimezone: true }),
    piiPurgedAt: timestamp('pii_purged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantSessionIdentityUnique: unique('capture_participants_id_org_session_unique').on(
      table.id,
      table.organizationId,
      table.sessionId,
    ),
    tenantSessionAttemptIdentityUnique: unique(
      'capture_participants_id_org_session_attempt_unique',
    ).on(table.id, table.organizationId, table.sessionId, table.attemptId),
    tenantRecordingIdentityUnique: unique(
      'capture_participants_id_org_session_attempt_recording_unique',
    ).on(
      table.id,
      table.organizationId,
      table.sessionId,
      table.attemptId,
      table.providerRecordingId,
    ),
    providerRecordingIdentityUidx: uniqueIndex(
      'capture_participants_org_provider_recording_participant_uidx',
    ).on(
      table.organizationId,
      table.provider,
      table.providerRecordingId,
      table.providerParticipantId,
    ),
    sessionSeenIdx: index('capture_participants_org_session_seen_idx').on(
      table.organizationId,
      table.sessionId,
      table.lastSeenAt,
    ),
    attemptIdx: index('capture_participants_org_attempt_idx').on(
      table.organizationId,
      table.attemptId,
    ),
    emailHmacIdx: index('capture_participants_org_email_hmac_idx')
      .on(table.organizationId, table.normalizedEmailHmacSha256)
      .where(sql`${table.normalizedEmailHmacSha256} is not null`),
    piiPurgeIdx: index('capture_participants_pii_purge_idx')
      .on(table.piiRetentionExpiresAt)
      .where(sql`${table.piiPurgedAt} is null and ${table.piiRetentionExpiresAt} is not null`),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_participants_session_tenant_fk',
    }).onDelete('cascade'),
    attemptSessionTenantFk: foreignKey({
      columns: [table.attemptId, table.organizationId, table.sessionId],
      foreignColumns: [
        meetingCaptureAttempts.id,
        meetingCaptureAttempts.organizationId,
        meetingCaptureAttempts.sessionId,
      ],
      name: 'capture_participants_attempt_session_tenant_fk',
    }).onDelete('cascade'),
    matchedMembershipTenantFk: foreignKey({
      columns: [table.matchedMembershipId, table.organizationId, table.matchedUserId],
      foreignColumns: [members.id, members.organizationId, members.userId],
      name: 'capture_participants_matched_membership_tenant_fk',
    }).onDelete('restrict'),
    providerIdentityCheck: check(
      'capture_participants_provider_identity_check',
      sql`length(trim(${table.provider})) between 1 and 64 and length(trim(${table.providerRecordingId})) between 1 and 512 and length(trim(${table.providerParticipantId})) between 1 and 512`,
    ),
    displayNameCheck: check(
      'capture_participants_display_name_check',
      sql`${table.displayName} is null or (length(trim(${table.displayName})) between 1 and 240 and ${table.displayName} !~ '[[:cntrl:]]' and ${table.displayName} !~* '[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+' and ${table.displayName} !~* '(https?://|www\.|bearer|token|password|passcode|secret)')`,
    ),
    extraDataCheck: check(
      'capture_participants_extra_data_check',
      sql`${table.extraData} is null or (jsonb_typeof(${table.extraData}) = 'object' and octet_length(${table.extraData}::text) <= 8192 and (${table.extraData} - array['role','department','location','participant_type','guest','source_label']) = '{}'::jsonb and not jsonb_path_exists(${table.extraData}, '$.* ? (@.type() == "object" || @.type() == "array")') and ${table.extraData}::text !~* '([^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+|https?://|www\.|bearer|token|password|passcode|secret|api[_ -]?key)')`,
    ),
    emailTupleCheck: check(
      'capture_participants_email_tuple_check',
      sql`(${table.emailSource} = 'NONE' and ${table.emailEncrypted} is null and ${table.emailEncryptionKeyVersion} is null and ${table.normalizedEmailHmacSha256} is null and ${table.emailConfidence} is null and ${table.emailVerifiedAt} is null and ${table.emailMatchEvidenceSha256} is null and ${table.matchedUserId} is null and ${table.matchedMembershipId} is null) or (${table.emailSource} = 'RECALL_IDENTIFICATION' and ${table.emailEncrypted} is not null and ${table.emailEncryptionKeyVersion} is not null and ${table.normalizedEmailHmacSha256} is not null and ${table.emailConfidence} is not null and ${table.emailConfidence} between 0 and 1 and ${table.emailVerifiedAt} is null and ${table.emailMatchEvidenceSha256} is null and ${table.matchedUserId} is null and ${table.matchedMembershipId} is null) or (${table.emailSource} = 'CALENDAR_EXACT' and ${table.emailEncrypted} is not null and ${table.emailEncryptionKeyVersion} is not null and ${table.normalizedEmailHmacSha256} is not null and ${table.emailConfidence} = 1 and ${table.emailVerifiedAt} is not null and ${table.emailMatchEvidenceSha256} is not null and ${table.emailMatchEvidenceSha256} ~ '^[0-9a-f]{64}$' and ${table.matchedUserId} is not null and ${table.matchedMembershipId} is not null) or (${table.emailSource} = 'USER_OVERRIDE' and ${table.emailEncrypted} is not null and ${table.emailEncryptionKeyVersion} is not null and ${table.normalizedEmailHmacSha256} is not null and ${table.emailConfidence} = 1 and ${table.emailVerifiedAt} is not null and ${table.emailMatchEvidenceSha256} is null)`,
    ),
    emailEnvelopeCheck: check(
      'capture_participants_email_envelope_check',
      sql`${table.emailEncrypted} is null or (${table.emailEncrypted} ~ '^aead1\\.[1-9][0-9]*\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{22}$' and split_part(${table.emailEncrypted}, '.', 2)::integer = ${table.emailEncryptionKeyVersion} and ${table.emailEncrypted} !~ '@' and ${table.normalizedEmailHmacSha256} ~ '^[0-9a-f]{64}$')`,
    ),
    matchedMembershipCheck: check(
      'capture_participants_matched_membership_check',
      sql`(${table.matchedUserId} is null and ${table.matchedMembershipId} is null) or (${table.matchedUserId} is not null and ${table.matchedMembershipId} is not null)`,
    ),
    unknownEmailCheck: check(
      'capture_participants_unknown_email_check',
      sql`(${table.isUnknown} = false) or (${table.providerParticipantId} ~ '^unknown_[0-9a-f]{64}$' and ${table.emailSource} in ('NONE', 'USER_OVERRIDE'))`,
    ),
    observationCheck: check(
      'capture_participants_observation_check',
      sql`${table.lastSeenAt} >= ${table.firstSeenAt}`,
    ),
    versionCheck: check(
      'capture_participants_version_check',
      sql`${table.providerRevision} >= 0 and ${table.version} > 0`,
    ),
    purgeCheck: check(
      'capture_participants_pii_purge_check',
      sql`${table.piiPurgedAt} is null or (${table.displayName} is null and ${table.emailEncrypted} is null and ${table.emailEncryptionKeyVersion} is null and ${table.normalizedEmailHmacSha256} is null and ${table.emailSource} = 'NONE' and ${table.emailConfidence} is null and ${table.emailVerifiedAt} is null and ${table.emailMatchEvidenceSha256} is null and ${table.matchedUserId} is null and ${table.matchedMembershipId} is null and ${table.extraData} is null)`,
    ),
  }),
);

/** Append-only participant presence and metadata events. */
export const meetingCaptureParticipantEvents = pgTable(
  'meeting_capture_participant_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull(),
    sessionId: text('session_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    participantId: text('participant_id').notNull(),
    providerRecordingId: text('provider_recording_id').notNull(),
    artifactId: text('artifact_id'),
    type: meetingCaptureParticipantEventTypeEnum('type').notNull(),
    providerEventId: text('provider_event_id'),
    eventFingerprintSha256: text('event_fingerprint_sha256'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    sourceOrdinal: integer('source_ordinal').notNull(),
    providerRevision: integer('provider_revision').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerEventReplayUidx: uniqueIndex('capture_participant_events_provider_event_uidx')
      .on(table.organizationId, table.attemptId, table.providerRecordingId, table.providerEventId)
      .where(sql`${table.providerEventId} is not null`),
    fingerprintReplayUidx: uniqueIndex('capture_participant_events_fingerprint_uidx')
      .on(
        table.organizationId,
        table.attemptId,
        table.providerRecordingId,
        table.eventFingerprintSha256,
      )
      .where(sql`${table.eventFingerprintSha256} is not null`),
    sourceOrdinalUidx: uniqueIndex('capture_participant_events_source_ordinal_uidx').on(
      table.organizationId,
      table.attemptId,
      table.providerRecordingId,
      table.sourceOrdinal,
    ),
    participantOrderIdx: index('capture_participant_events_participant_order_idx').on(
      table.organizationId,
      table.attemptId,
      table.providerRecordingId,
      table.participantId,
      table.occurredAt,
      table.sourceOrdinal,
      table.providerRevision,
      table.id,
    ),
    sessionOrderIdx: index('capture_participant_events_session_order_idx').on(
      table.organizationId,
      table.attemptId,
      table.providerRecordingId,
      table.occurredAt,
      table.sourceOrdinal,
      table.providerRevision,
      table.id,
    ),
    participantTenantFk: foreignKey({
      columns: [
        table.participantId,
        table.organizationId,
        table.sessionId,
        table.attemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureParticipants.id,
        meetingCaptureParticipants.organizationId,
        meetingCaptureParticipants.sessionId,
        meetingCaptureParticipants.attemptId,
        meetingCaptureParticipants.providerRecordingId,
      ],
      name: 'capture_participant_events_participant_tenant_fk',
    }).onDelete('cascade'),
    artifactTenantFk: foreignKey({
      columns: [
        table.artifactId,
        table.organizationId,
        table.sessionId,
        table.attemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureArtifacts.id,
        meetingCaptureArtifacts.organizationId,
        meetingCaptureArtifacts.sessionId,
        meetingCaptureArtifacts.attemptId,
        meetingCaptureArtifacts.providerRecordingId,
      ],
      name: 'capture_participant_events_artifact_tenant_fk',
    }).onDelete('restrict'),
    replayCheck: check(
      'capture_participant_events_replay_check',
      sql`(${table.eventFingerprintSha256} is null or ${table.eventFingerprintSha256} ~ '^[0-9a-f]{64}$') and (${table.providerEventId} is null or length(trim(${table.providerEventId})) between 1 and 512) and (${table.eventFingerprintSha256} is not null or ${table.providerEventId} is not null)`,
    ),
    revisionCheck: check(
      'capture_participant_events_revision_check',
      sql`${table.providerRevision} >= 0 and ${table.sourceOrdinal} >= 0`,
    ),
  }),
);

/** Immutable provider transcript downloads and their canonicalization lifecycle. */
export const meetingCaptureTranscriptRevisions = pgTable(
  'meeting_capture_transcript_revisions',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull(),
    sessionId: text('session_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    artifactId: text('artifact_id'),
    provider: text('provider').notNull(),
    providerRecordingId: text('provider_recording_id').notNull(),
    providerTranscriptId: text('provider_transcript_id'),
    status: meetingCaptureTranscriptRevisionStatusEnum('status').notNull().default('PENDING'),
    contentSha256: text('content_sha256'),
    providerRevision: integer('provider_revision').notNull(),
    utteranceCount: integer('utterance_count'),
    segmentCount: integer('segment_count'),
    wordCount: integer('word_count'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    downloadedAt: timestamp('downloaded_at', { withTimezone: true }),
    parsedAt: timestamp('parsed_at', { withTimezone: true }),
    canonicalAt: timestamp('canonical_at', { withTimezone: true }),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    failureCode: text('failure_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantSessionIdentityUnique: unique('capture_transcript_revisions_id_org_session_unique').on(
      table.id,
      table.organizationId,
      table.sessionId,
    ),
    tenantRecordingIdentityUnique: unique(
      'capture_transcript_revisions_id_org_session_attempt_recording_unique',
    ).on(
      table.id,
      table.organizationId,
      table.sessionId,
      table.attemptId,
      table.providerRecordingId,
    ),
    recordingRevisionUidx: uniqueIndex('capture_transcript_revisions_recording_revision_uidx').on(
      table.organizationId,
      table.provider,
      table.providerRecordingId,
      table.providerRevision,
    ),
    providerTranscriptReplayUidx: uniqueIndex(
      'capture_transcript_revisions_provider_transcript_uidx',
    )
      .on(table.organizationId, table.provider, table.providerTranscriptId, table.providerRevision)
      .where(sql`${table.providerTranscriptId} is not null`),
    contentReplayUidx: uniqueIndex('capture_transcript_revisions_session_content_uidx')
      .on(table.organizationId, table.sessionId, table.contentSha256)
      .where(sql`${table.contentSha256} is not null`),
    oneCanonicalUidx: uniqueIndex('capture_transcript_revisions_one_canonical_uidx')
      .on(table.organizationId, table.sessionId)
      .where(sql`${table.status} = 'CANONICAL'`),
    lifecycleIdx: index('capture_transcript_revisions_lifecycle_idx').on(
      table.status,
      table.updatedAt,
    ),
    sessionRevisionIdx: index('capture_transcript_revisions_session_revision_idx').on(
      table.organizationId,
      table.sessionId,
      table.providerRevision,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_transcript_revisions_session_tenant_fk',
    }).onDelete('cascade'),
    attemptSessionTenantFk: foreignKey({
      columns: [table.attemptId, table.organizationId, table.sessionId],
      foreignColumns: [
        meetingCaptureAttempts.id,
        meetingCaptureAttempts.organizationId,
        meetingCaptureAttempts.sessionId,
      ],
      name: 'capture_transcript_revisions_attempt_session_tenant_fk',
    }).onDelete('cascade'),
    artifactTenantFk: foreignKey({
      columns: [
        table.artifactId,
        table.organizationId,
        table.sessionId,
        table.attemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureArtifacts.id,
        meetingCaptureArtifacts.organizationId,
        meetingCaptureArtifacts.sessionId,
        meetingCaptureArtifacts.attemptId,
        meetingCaptureArtifacts.providerRecordingId,
      ],
      name: 'capture_transcript_revisions_artifact_tenant_fk',
    }).onDelete('restrict'),
    providerCheck: check(
      'capture_transcript_revisions_provider_check',
      sql`length(trim(${table.provider})) between 1 and 64 and length(trim(${table.providerRecordingId})) between 1 and 512 and (${table.providerTranscriptId} is null or length(trim(${table.providerTranscriptId})) between 1 and 512)`,
    ),
    hashCheck: check(
      'capture_transcript_revisions_hash_check',
      sql`${table.contentSha256} is null or ${table.contentSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    countsCheck: check(
      'capture_transcript_revisions_counts_check',
      sql`${table.providerRevision} >= 0 and (${table.utteranceCount} is null or ${table.utteranceCount} >= 0) and (${table.segmentCount} is null or ${table.segmentCount} >= 0) and (${table.wordCount} is null or ${table.wordCount} >= 0)`,
    ),
    lifecycleCheck: check(
      'capture_transcript_revisions_lifecycle_check',
      sql`(${table.status} = 'PENDING' and ${table.downloadedAt} is null and ${table.parsedAt} is null and ${table.canonicalAt} is null and ${table.supersededAt} is null and ${table.failedAt} is null and ${table.failureCode} is null) or (${table.status} = 'DOWNLOADED' and ${table.downloadedAt} is not null and ${table.downloadedAt} >= ${table.requestedAt} and ${table.contentSha256} is not null and ${table.parsedAt} is null and ${table.canonicalAt} is null and ${table.supersededAt} is null and ${table.failedAt} is null and ${table.failureCode} is null) or (${table.status} = 'PARSED' and ${table.downloadedAt} is not null and ${table.downloadedAt} >= ${table.requestedAt} and ${table.parsedAt} is not null and ${table.parsedAt} >= ${table.downloadedAt} and ${table.contentSha256} is not null and ${table.canonicalAt} is null and ${table.supersededAt} is null and ${table.failedAt} is null and ${table.failureCode} is null) or (${table.status} = 'CANONICAL' and ${table.artifactId} is not null and ${table.downloadedAt} is not null and ${table.downloadedAt} >= ${table.requestedAt} and ${table.parsedAt} is not null and ${table.parsedAt} >= ${table.downloadedAt} and ${table.canonicalAt} is not null and ${table.canonicalAt} >= ${table.parsedAt} and ${table.contentSha256} is not null and ${table.supersededAt} is null and ${table.failedAt} is null and ${table.failureCode} is null) or (${table.status} = 'SUPERSEDED' and ${table.downloadedAt} is not null and ${table.parsedAt} is not null and ${table.parsedAt} >= ${table.downloadedAt} and ${table.supersededAt} is not null and ${table.supersededAt} >= ${table.parsedAt} and ${table.contentSha256} is not null and ${table.failedAt} is null and ${table.failureCode} is null) or (${table.status} = 'FAILED' and ${table.failedAt} is not null and ${table.failedAt} >= ${table.requestedAt} and ${table.failureCode} is not null and length(trim(${table.failureCode})) between 1 and 120 and ${table.canonicalAt} is null and ${table.supersededAt} is null)`,
    ),
  }),
);

/** Append-only participant identity/email correction audit without raw email. */
export const meetingCaptureParticipantCorrections = pgTable(
  'meeting_capture_participant_corrections',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull(),
    sessionId: text('session_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    providerRecordingId: text('provider_recording_id').notNull(),
    participantId: text('participant_id').notNull(),
    actorUserIdSnapshot: text('actor_user_id_snapshot').notNull(),
    actorMembershipIdSnapshot: text('actor_membership_id_snapshot').notNull(),
    expectedVersion: integer('expected_version').notNull(),
    resultingVersion: integer('resulting_version').notNull(),
    beforeIdentityFingerprintSha256: text('before_identity_fingerprint_sha256').notNull(),
    afterIdentityFingerprintSha256: text('after_identity_fingerprint_sha256').notNull(),
    beforeEmailHmacSha256: text('before_email_hmac_sha256'),
    afterEmailHmacSha256: text('after_email_hmac_sha256'),
    beforeMatchedUserId: text('before_matched_user_id'),
    afterMatchedUserId: text('after_matched_user_id'),
    beforeMatchedMembershipId: text('before_matched_membership_id'),
    afterMatchedMembershipId: text('after_matched_membership_id'),
    beforeEmailSource: meetingCaptureParticipantEmailSourceEnum('before_email_source').notNull(),
    afterEmailSource: meetingCaptureParticipantEmailSourceEnum('after_email_source').notNull(),
    beforeEmailConfidence: real('before_email_confidence'),
    afterEmailConfidence: real('after_email_confidence'),
    beforeEmailVerifiedAt: timestamp('before_email_verified_at', { withTimezone: true }),
    afterEmailVerifiedAt: timestamp('after_email_verified_at', { withTimezone: true }),
    beforeEmailMatchEvidenceSha256: text('before_email_match_evidence_sha256'),
    afterEmailMatchEvidenceSha256: text('after_email_match_evidence_sha256'),
    attributionSource: meetingCaptureAttributionSourceEnum('attribution_source').notNull(),
    reason: text('reason').notNull(),
    correctedAt: timestamp('corrected_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    participantVersionUidx: uniqueIndex('capture_participant_corrections_version_uidx').on(
      table.participantId,
      table.resultingVersion,
    ),
    participantOrderIdx: index('capture_participant_corrections_order_idx').on(
      table.organizationId,
      table.sessionId,
      table.participantId,
      table.resultingVersion,
    ),
    participantTenantFk: foreignKey({
      columns: [
        table.participantId,
        table.organizationId,
        table.sessionId,
        table.attemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureParticipants.id,
        meetingCaptureParticipants.organizationId,
        meetingCaptureParticipants.sessionId,
        meetingCaptureParticipants.attemptId,
        meetingCaptureParticipants.providerRecordingId,
      ],
      name: 'capture_participant_corrections_participant_tenant_fk',
    }).onDelete('restrict'),
    versionCheck: check(
      'capture_participant_corrections_version_check',
      sql`${table.expectedVersion} > 0 and ${table.resultingVersion} = ${table.expectedVersion} + 1`,
    ),
    hashCheck: check(
      'capture_participant_corrections_hash_check',
      sql`${table.beforeIdentityFingerprintSha256} ~ '^[0-9a-f]{64}$' and ${table.afterIdentityFingerprintSha256} ~ '^[0-9a-f]{64}$' and (${table.beforeEmailHmacSha256} is null or ${table.beforeEmailHmacSha256} ~ '^[0-9a-f]{64}$') and (${table.afterEmailHmacSha256} is null or ${table.afterEmailHmacSha256} ~ '^[0-9a-f]{64}$')`,
    ),
    auditEmailHashCheck: check(
      'capture_participant_corrections_email_evidence_check',
      sql`(${table.beforeEmailHmacSha256} is null or ${table.beforeEmailHmacSha256} ~ '^[0-9a-f]{64}$') and (${table.afterEmailHmacSha256} is null or ${table.afterEmailHmacSha256} ~ '^[0-9a-f]{64}$') and (${table.beforeEmailMatchEvidenceSha256} is null or ${table.beforeEmailMatchEvidenceSha256} ~ '^[0-9a-f]{64}$') and (${table.afterEmailMatchEvidenceSha256} is null or ${table.afterEmailMatchEvidenceSha256} ~ '^[0-9a-f]{64}$')`,
    ),
    actorReasonCheck: check(
      'capture_participant_corrections_actor_reason_check',
      sql`length(trim(${table.actorUserIdSnapshot})) between 1 and 200 and length(trim(${table.actorMembershipIdSnapshot})) between 1 and 200 and length(trim(${table.reason})) between 3 and 500 and ${table.reason} !~ '[[:cntrl:]]'`,
    ),
  }),
);

export type MeetingCaptureParticipant = typeof meetingCaptureParticipants.$inferSelect;
export type MeetingCaptureParticipantEvent = typeof meetingCaptureParticipantEvents.$inferSelect;
export type MeetingCaptureTranscriptRevision =
  typeof meetingCaptureTranscriptRevisions.$inferSelect;
