import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { organizations, users } from './auth';
import { calendarEvents } from './calendar';
import {
  meetingCaptureArtifactStatusEnum,
  meetingCaptureArtifactTypeEnum,
  meetingCaptureAttemptStatusEnum,
  meetingCaptureBotAuthorityStatusEnum,
  meetingCaptureCommandStatusEnum,
  meetingCaptureCommandActorKindEnum,
  meetingCaptureCommandTargetKindEnum,
  meetingCaptureCommandTypeEnum,
  meetingCaptureConsentActionEnum,
  meetingCaptureDecisionSourceEnum,
  meetingCaptureOwnerModeEnum,
  meetingCaptureOwnershipStateEnum,
  meetingCapturePlatformEnum,
  meetingCapturePolicyModeEnum,
  meetingCapturePolicyScopeEnum,
  meetingCaptureSessionStatusEnum,
  meetingCaptureSurfaceEnum,
  meetingCaptureWebhookStatusEnum,
  meetingNoteStatusEnum,
} from './enums';
import { meetings } from './meetings';
import { meetingCaptureOccurrenceCalendarEvents, meetingCaptureOccurrences } from './capture-mode';
import { createId } from './utils';

export type CaptureProviderName = 'recall' | 'fake' | (string & {});
export type CaptureSessionSource = 'CALENDAR' | 'MANUAL' | 'BROWSER' | 'POLICY' | 'RETRY';

export interface MeetingNoteDocument {
  summary?: string;
  highlights?: string[];
  decisions?: Array<{ text: string; speaker?: string; timestampSeconds?: number }>;
  actionItems?: Array<{
    text: string;
    assignee?: string;
    dueDate?: string;
    timestampSeconds?: number;
  }>;
  chapters?: Array<{ title: string; startSeconds: number; summary?: string }>;
}

export interface MeetingCapturePolicySnapshot {
  scope: (typeof meetingCapturePolicyScopeEnum.enumValues)[number];
  version: number;
  mode: (typeof meetingCapturePolicyModeEnum.enumValues)[number];
  provider: string;
  botDisplayName: string;
  captureVideo: boolean;
  retentionHours: number;
  joinLeadSeconds: number;
  consentVersion?: string;
}

export interface MeetingCaptureConsentSnapshot {
  action: 'GRANTED';
  disclosureVersion: string;
  disclosureSha256: string;
  occurredAt: string;
}

/**
 * Gateway-owned, immutable disclosure registry.  Clients never select a
 * version or hash: they can only accept the currently-valid entry for their
 * signed capture surface.  Legal/content publication is deliberately a
 * server-side operational action; an empty registry fails capture closed.
 */
export const meetingCaptureDisclosures = pgTable(
  'meeting_capture_disclosures',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    surface: meetingCaptureSurfaceEnum('surface').notNull(),
    version: text('version').notNull(),
    sha256: text('sha256').notNull(),
    documentUrl: text('document_url').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    surfaceVersionUidx: uniqueIndex('capture_disclosures_surface_version_uidx').on(
      table.surface,
      table.version,
    ),
    activeLookupIdx: index('capture_disclosures_active_lookup_idx').on(
      table.surface,
      table.publishedAt,
      table.expiresAt,
      table.revokedAt,
    ),
    versionCheck: check(
      'capture_disclosures_version_check',
      sql`${table.version} = btrim(${table.version}) and length(${table.version}) between 1 and 100`,
    ),
    hashCheck: check('capture_disclosures_hash_check', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    documentUrlCheck: check(
      'capture_disclosures_document_url_check',
      sql`${table.documentUrl} ~ '^https://' and length(${table.documentUrl}) <= 2048`,
    ),
    lifecycleCheck: check(
      'capture_disclosures_lifecycle_check',
      sql`(${table.expiresAt} is null or ${table.expiresAt} > ${table.publishedAt}) and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.publishedAt})`,
    ),
  }),
);

export const meetingCapturePolicies = pgTable(
  'meeting_capture_policies',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    scope: meetingCapturePolicyScopeEnum('scope').notNull().default('USER'),
    version: integer('version').notNull().default(1),
    mode: meetingCapturePolicyModeEnum('mode').notNull().default('DISABLED'),
    provider: text('provider').$type<CaptureProviderName>().notNull().default('recall'),
    botDisplayName: text('bot_display_name').notNull().default('Collabute Notetaker'),
    captureVideo: boolean('capture_video').notNull().default(false),
    retentionHours: integer('retention_hours').notNull().default(168),
    joinLeadSeconds: integer('join_lead_seconds').notNull().default(0),
    consentVersion: text('consent_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_policies_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    organizationDefaultUidx: uniqueIndex('capture_policies_org_default_uidx')
      .on(table.organizationId)
      .where(sql`${table.scope} = 'ORGANIZATION'`),
    organizationUserUidx: uniqueIndex('capture_policies_org_user_override_uidx')
      .on(table.organizationId, table.userId)
      .where(sql`${table.scope} = 'USER'`),
    organizationModeIdx: index('capture_policies_org_mode_idx').on(
      table.organizationId,
      table.mode,
    ),
    providerCheck: check(
      'capture_policies_provider_check',
      sql`length(trim(${table.provider})) > 0`,
    ),
    retentionCheck: check(
      'capture_policies_retention_check',
      sql`${table.retentionHours} between 1 and 744`,
    ),
    leadCheck: check(
      'capture_policies_join_lead_check',
      sql`${table.joinLeadSeconds} between 0 and 3600`,
    ),
    scopeUserCheck: check(
      'capture_policies_scope_user_check',
      sql`(${table.scope} = 'ORGANIZATION' and ${table.userId} is null) or (${table.scope} = 'USER' and ${table.userId} is not null)`,
    ),
    versionCheck: check('capture_policies_version_check', sql`${table.version} > 0`),
  }),
);

export const meetingCaptureConsentReceipts = pgTable(
  'meeting_capture_consent_receipts',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    policyId: text('policy_id'),
    disclosureId: text('disclosure_id'),
    surface: meetingCaptureSurfaceEnum('surface'),
    acceptedClientSessionId: text('accepted_client_session_id'),
    action: meetingCaptureConsentActionEnum('action').notNull(),
    disclosureVersion: text('disclosure_version').notNull(),
    disclosureSha256: text('disclosure_sha256').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    source: text('source').notNull().default('web'),
    ipAddressHash: text('ip_address_hash'),
    userAgent: text('user_agent'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_consents_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    organizationIdempotencyUidx: uniqueIndex('capture_consents_org_idempotency_uidx').on(
      table.organizationId,
      table.idempotencyKey,
    ),
    userOccurredIdx: index('capture_consents_user_occurred_idx').on(
      table.organizationId,
      table.userId,
      table.occurredAt,
    ),
    policyTenantFk: foreignKey({
      columns: [table.policyId, table.organizationId],
      foreignColumns: [meetingCapturePolicies.id, meetingCapturePolicies.organizationId],
      name: 'capture_consents_policy_tenant_fk',
    }).onDelete('restrict'),
    disclosureFk: foreignKey({
      columns: [table.disclosureId],
      foreignColumns: [meetingCaptureDisclosures.id],
      name: 'capture_consents_disclosure_fk',
    }).onDelete('restrict'),
    activeUserSurfaceIdx: index('capture_consents_active_user_surface_idx').on(
      table.organizationId,
      table.userId,
      table.surface,
      table.expiresAt,
      table.revokedAt,
    ),
    disclosureHashCheck: check(
      'capture_consents_disclosure_hash_check',
      sql`${table.disclosureSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    receiptLifecycleCheck: check(
      'capture_consents_receipt_lifecycle_check',
      sql`(${table.action} = 'GRANTED' and ${table.disclosureId} is not null and ${table.surface} is not null and ${table.acceptedClientSessionId} is not null and ${table.acceptedAt} is not null and ${table.expiresAt} is not null and ${table.expiresAt} > ${table.acceptedAt} and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.acceptedAt})) or (${table.action} = 'REVOKED' and ${table.revokedAt} is not null)`,
    ),
  }),
);

export const meetingCaptureSessions = pgTable(
  'meeting_capture_sessions',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    policyId: text('policy_id'),
    consentReceiptId: text('consent_receipt_id'),
    calendarEventId: text('calendar_event_id'),
    meetingId: text('meeting_id'),
    occurrenceId: text('occurrence_id'),
    policyModeSnapshot: meetingCapturePolicyModeEnum('policy_mode_snapshot').notNull(),
    policySnapshot: jsonb('policy_snapshot').$type<MeetingCapturePolicySnapshot>().notNull(),
    consentSnapshot: jsonb('consent_snapshot').$type<MeetingCaptureConsentSnapshot>(),
    consentActionSnapshot: meetingCaptureConsentActionEnum('consent_action_snapshot'),
    consentDisclosureVersion: text('consent_disclosure_version'),
    consentDisclosureSha256: text('consent_disclosure_sha256'),
    platform: meetingCapturePlatformEnum('platform').notNull(),
    provider: text('provider').$type<CaptureProviderName>().notNull().default('recall'),
    source: text('source').$type<CaptureSessionSource>().notNull(),
    status: meetingCaptureSessionStatusEnum('status').notNull().default('REQUESTED'),
    meetingUrl: text('meeting_url').notNull(),
    meetingUrlSha256: text('meeting_url_sha256').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requiredArtifactTypes: meetingCaptureArtifactTypeEnum('required_artifact_types')
      .array()
      .notNull()
      .default(sql`ARRAY['TRANSCRIPT']::"MeetingCaptureArtifactType"[]`),
    scheduledJoinAt: timestamp('scheduled_join_at', { withTimezone: true }),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    lastProviderCode: text('last_provider_code'),
    lastProviderSubCode: text('last_provider_sub_code'),
    lastError: text('last_error'),
    fatalObserved: boolean('fatal_observed').notNull().default(false),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_sessions_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    occurrenceTenantIdentityUnique: unique('capture_sessions_id_org_occurrence_unique').on(
      table.id,
      table.organizationId,
      table.occurrenceId,
    ),
    organizationIdempotencyUidx: uniqueIndex('capture_sessions_org_idempotency_uidx').on(
      table.organizationId,
      table.idempotencyKey,
    ),
    calendarEventUidx: uniqueIndex('capture_sessions_org_calendar_event_uidx').on(
      table.organizationId,
      table.calendarEventId,
    ),
    meetingUidx: uniqueIndex('capture_sessions_org_meeting_uidx').on(
      table.organizationId,
      table.meetingId,
    ),
    organizationStatusIdx: index('capture_sessions_org_status_idx').on(
      table.organizationId,
      table.status,
    ),
    scheduledJoinIdx: index('capture_sessions_scheduled_join_idx').on(table.scheduledJoinAt),
    schedulerStatusTimeIdx: index('capture_sessions_scheduler_status_time_idx').on(
      table.status,
      table.scheduledJoinAt,
    ),
    stuckStatusUpdatedIdx: index('capture_sessions_stuck_status_updated_idx').on(
      table.status,
      table.updatedAt,
    ),
    policyTenantFk: foreignKey({
      columns: [table.policyId, table.organizationId],
      foreignColumns: [meetingCapturePolicies.id, meetingCapturePolicies.organizationId],
      name: 'capture_sessions_policy_tenant_fk',
    }).onDelete('restrict'),
    consentTenantFk: foreignKey({
      columns: [table.consentReceiptId, table.organizationId],
      foreignColumns: [
        meetingCaptureConsentReceipts.id,
        meetingCaptureConsentReceipts.organizationId,
      ],
      name: 'capture_sessions_consent_tenant_fk',
    }).onDelete('restrict'),
    calendarTenantFk: foreignKey({
      columns: [table.calendarEventId, table.organizationId],
      foreignColumns: [calendarEvents.id, calendarEvents.organizationId],
      name: 'capture_sessions_calendar_tenant_fk',
    }).onDelete('restrict'),
    meetingTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'capture_sessions_meeting_tenant_fk',
    }).onDelete('restrict'),
    meetingOccurrenceTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId, table.occurrenceId],
      foreignColumns: [meetings.id, meetings.organizationId, meetings.captureOccurrenceId],
      name: 'capture_sessions_meeting_occurrence_tenant_fk',
    }).onDelete('restrict'),
    occurrenceTenantFk: foreignKey({
      columns: [table.occurrenceId, table.organizationId],
      foreignColumns: [meetingCaptureOccurrences.id, meetingCaptureOccurrences.organizationId],
      name: 'capture_sessions_occurrence_tenant_fk',
    }).onDelete('restrict'),
    calendarOccurrenceTenantFk: foreignKey({
      columns: [table.calendarEventId, table.organizationId, table.occurrenceId],
      foreignColumns: [
        meetingCaptureOccurrenceCalendarEvents.calendarEventId,
        meetingCaptureOccurrenceCalendarEvents.organizationId,
        meetingCaptureOccurrenceCalendarEvents.occurrenceId,
      ],
      name: 'capture_sessions_calendar_occurrence_tenant_fk',
    }).onDelete('restrict'),
    providerCheck: check(
      'capture_sessions_provider_check',
      sql`length(trim(${table.provider})) > 0`,
    ),
    sourceCheck: check(
      'capture_sessions_source_check',
      sql`${table.source} in ('CALENDAR', 'MANUAL', 'BROWSER', 'POLICY', 'RETRY')`,
    ),
    meetingUrlHashCheck: check(
      'capture_sessions_meeting_url_hash_check',
      sql`${table.meetingUrlSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    consentHashCheck: check(
      'capture_sessions_consent_hash_check',
      sql`${table.consentDisclosureSha256} is null or ${table.consentDisclosureSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    askEachConsentCheck: check(
      'capture_sessions_ask_each_consent_check',
      sql`${table.policyModeSnapshot} <> 'ASK_EACH' or (${table.consentReceiptId} is not null and ${table.consentSnapshot} is not null and ${table.consentActionSnapshot} = 'GRANTED' and ${table.consentDisclosureVersion} is not null and ${table.consentDisclosureSha256} is not null)`,
    ),
    consentSnapshotPairCheck: check(
      'capture_sessions_consent_snapshot_pair_check',
      sql`(${table.consentActionSnapshot} is null and ${table.consentDisclosureVersion} is null and ${table.consentDisclosureSha256} is null and ${table.consentSnapshot} is null) or (${table.consentActionSnapshot} is not null and ${table.consentDisclosureVersion} is not null and ${table.consentDisclosureSha256} is not null and ${table.consentSnapshot} is not null)`,
    ),
    consentSnapshotIntegrityCheck: check(
      'capture_sessions_consent_snapshot_integrity_check',
      sql`${table.consentSnapshot} is null or (${table.consentSnapshot}->>'action' = ${table.consentActionSnapshot}::text and ${table.consentSnapshot}->>'disclosureVersion' = ${table.consentDisclosureVersion} and ${table.consentSnapshot}->>'disclosureSha256' = ${table.consentDisclosureSha256})`,
    ),
    versionCheck: check('capture_sessions_version_check', sql`${table.version} > 0`),
  }),
);

/**
 * An encrypted, server-only capability for one BOT ownership generation.
 *
 * This intentionally stores no plaintext ownership lease. Workers must unwrap
 * the capability with a configured keyring and then re-read the ownership row
 * with the same tenant and generation before they may heartbeat, activate, or
 * release the provider session.
 */
export const meetingCaptureBotAuthorities = pgTable(
  'meeting_capture_bot_authorities',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull(),
    occurrenceId: text('occurrence_id').notNull(),
    ownershipId: text('ownership_id').notNull(),
    generation: integer('generation').notNull(),
    encryptedCapability: text('encrypted_capability').notNull(),
    encryptionKeyId: text('encryption_key_id').notNull(),
    capabilitySha256: text('capability_sha256').notNull(),
    status: meetingCaptureBotAuthorityStatusEnum('status').notNull().default('ISSUED'),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_bot_authorities_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    commandFenceIdentityUnique: unique('capture_bot_authorities_command_fence_unique').on(
      table.id,
      table.organizationId,
      table.occurrenceId,
      table.generation,
    ),
    ownershipGenerationUidx: uniqueIndex('capture_bot_authorities_ownership_generation_uidx').on(
      table.organizationId,
      table.ownershipId,
      table.generation,
    ),
    resumableIdx: index('capture_bot_authorities_resumable_idx')
      .on(table.organizationId, table.occurrenceId, table.generation, table.expiresAt)
      .where(sql`${table.status} = 'ISSUED'`),
    occurrenceTenantFk: foreignKey({
      columns: [table.occurrenceId, table.organizationId],
      foreignColumns: [meetingCaptureOccurrences.id, meetingCaptureOccurrences.organizationId],
      name: 'capture_bot_authorities_occurrence_tenant_fk',
    }).onDelete('restrict'),
    organizationTenantFk: foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: 'capture_bot_authorities_org_fk',
    }).onDelete('cascade'),
    ownershipTenantFk: foreignKey({
      columns: [table.ownershipId, table.organizationId],
      foreignColumns: [meetingCaptureOwnerships.id, meetingCaptureOwnerships.organizationId],
      name: 'capture_bot_authorities_ownership_tenant_fk',
    }).onDelete('restrict'),
    generationCheck: check(
      'capture_bot_authorities_generation_check',
      sql`${table.generation} > 0`,
    ),
    keyIdCheck: check(
      'capture_bot_authorities_key_id_check',
      sql`${table.encryptionKeyId} = btrim(${table.encryptionKeyId}) and ${table.encryptionKeyId} ~ '^[A-Za-z0-9_-]{1,128}$'`,
    ),
    capabilityCiphertextCheck: check(
      'capture_bot_authorities_ciphertext_check',
      sql`${table.encryptedCapability} ~ '^v1:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{16,64}:[A-Za-z0-9_-]{16,64}:[A-Za-z0-9_-]+$' and length(${table.encryptedCapability}) <= 20000`,
    ),
    capabilityHashCheck: check(
      'capture_bot_authorities_capability_hash_check',
      sql`${table.capabilitySha256} ~ '^[0-9a-f]{64}$'`,
    ),
    lifecycleCheck: check(
      'capture_bot_authorities_lifecycle_check',
      sql`(${table.status} = 'ISSUED' and ${table.revokedAt} is null) or (${table.status} = 'REVOKED' and ${table.revokedAt} is not null)`,
    ),
    timestampOrderCheck: check(
      'capture_bot_authorities_timestamp_order_check',
      sql`${table.expiresAt} > ${table.issuedAt} and (${table.lastUsedAt} is null or ${table.lastUsedAt} >= ${table.issuedAt}) and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.issuedAt})`,
    ),
  }),
);

/** Durable gateway-owned outbox consumed by meeting-service workers. */
export const meetingCaptureCommands = pgTable(
  'meeting_capture_commands',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    calendarEventId: text('calendar_event_id'),
    occurrenceId: text('occurrence_id'),
    expectedOwnershipGeneration: integer('expected_ownership_generation'),
    botAuthorityId: text('bot_authority_id'),
    /** Explicit server-only BOT execution shape; null for every other command. */
    botExecutionKind: text('bot_execution_kind'),
    actorKind: meetingCaptureCommandActorKindEnum('actor_kind').notNull(),
    actorMembershipIdSnapshot: text('actor_membership_id_snapshot'),
    actorUserIdSnapshot: text('actor_user_id_snapshot'),
    type: meetingCaptureCommandTypeEnum('type').notNull(),
    targetKind: meetingCaptureCommandTargetKindEnum('target_kind').notNull(),
    status: meetingCaptureCommandStatusEnum('status').notNull().default('PENDING'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    payloadVersion: integer('payload_version').notNull().default(1),
    requestPayload: jsonb('request_payload').$type<Record<string, unknown>>().notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(10),
    leaseGeneration: integer('lease_generation').notNull().default(0),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_commands_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    organizationIdempotencyUidx: uniqueIndex('capture_commands_org_idempotency_uidx').on(
      table.organizationId,
      table.idempotencyKey,
    ),
    workerReadyIdx: index('capture_commands_worker_ready_idx')
      .on(table.status, table.nextRunAt)
      .where(sql`${table.status} in ('PENDING', 'RETRY_PENDING')`),
    leaseRecoveryIdx: index('capture_commands_lease_recovery_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.status} = 'PROCESSING'`),
    sessionStatusIdx: index('capture_commands_org_session_status_idx').on(
      table.organizationId,
      table.sessionId,
      table.status,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_commands_session_tenant_fk',
    }).onDelete('restrict'),
    sessionOccurrenceTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId, table.occurrenceId],
      foreignColumns: [
        meetingCaptureSessions.id,
        meetingCaptureSessions.organizationId,
        meetingCaptureSessions.occurrenceId,
      ],
      name: 'capture_commands_session_occurrence_tenant_fk',
    }).onDelete('restrict'),
    calendarTenantFk: foreignKey({
      columns: [table.calendarEventId, table.organizationId],
      foreignColumns: [calendarEvents.id, calendarEvents.organizationId],
      name: 'capture_commands_calendar_tenant_fk',
    }).onDelete('restrict'),
    occurrenceTenantFk: foreignKey({
      columns: [table.occurrenceId, table.organizationId],
      foreignColumns: [meetingCaptureOccurrences.id, meetingCaptureOccurrences.organizationId],
      name: 'capture_commands_occurrence_tenant_fk',
    }).onDelete('restrict'),
    botAuthorityFenceTenantFk: foreignKey({
      columns: [
        table.botAuthorityId,
        table.organizationId,
        table.occurrenceId,
        table.expectedOwnershipGeneration,
      ],
      foreignColumns: [
        meetingCaptureBotAuthorities.id,
        meetingCaptureBotAuthorities.organizationId,
        meetingCaptureBotAuthorities.occurrenceId,
        meetingCaptureBotAuthorities.generation,
      ],
      name: 'capture_commands_bot_authority_fence_tenant_fk',
    }).onDelete('restrict'),
    calendarOccurrenceTenantFk: foreignKey({
      columns: [table.calendarEventId, table.organizationId, table.occurrenceId],
      foreignColumns: [
        meetingCaptureOccurrenceCalendarEvents.calendarEventId,
        meetingCaptureOccurrenceCalendarEvents.organizationId,
        meetingCaptureOccurrenceCalendarEvents.occurrenceId,
      ],
      name: 'capture_commands_calendar_occurrence_tenant_fk',
    }).onDelete('restrict'),
    ownershipFenceCheck: check(
      'capture_commands_ownership_fence_check',
      sql`(${table.occurrenceId} is null and ${table.expectedOwnershipGeneration} is null) or (${table.occurrenceId} is not null and ${table.expectedOwnershipGeneration} is not null and ${table.expectedOwnershipGeneration} >= 0 and (${table.type} = 'PLAN' or ${table.expectedOwnershipGeneration} > 0) and ${table.targetKind} <> 'GLOBAL')`,
    ),
    botAuthorityFenceCheck: check(
      'capture_commands_bot_authority_fence_check',
      sql`${table.botAuthorityId} is null or (${table.occurrenceId} is not null and ${table.expectedOwnershipGeneration} > 0 and ${table.actorKind} = 'SYSTEM' and ${table.targetKind} <> 'GLOBAL')`,
    ),
    botExecutionShapeCheck: check(
      'capture_commands_bot_execution_shape_check',
      sql`(${table.botExecutionKind} is null and ${table.botAuthorityId} is null) or (${table.botExecutionKind} = 'BOT_EXECUTION' and ${table.type} = 'REJOIN' and ${table.actorKind} = 'SYSTEM' and ${table.targetKind} = 'SESSION' and ${table.sessionId} is not null and ${table.calendarEventId} is null and ${table.botAuthorityId} is not null and ${table.occurrenceId} is not null and ${table.expectedOwnershipGeneration} > 0)`,
    ),
    targetCheck: check(
      'capture_commands_target_check',
      sql`(${table.type} = 'PLAN' and ((${table.targetKind} = 'MANUAL' and ${table.sessionId} is null and ${table.calendarEventId} is null) or (${table.targetKind} = 'CALENDAR' and ${table.sessionId} is null and ${table.calendarEventId} is not null))) or (${table.type} = 'CANCEL' and ((${table.targetKind} = 'SESSION' and ${table.sessionId} is not null and ${table.calendarEventId} is null) or (${table.targetKind} = 'CALENDAR' and ${table.sessionId} is null and ${table.calendarEventId} is not null))) or (${table.type} in ('RETRY', 'REJOIN', 'DELETE_VENDOR_MEDIA') and ${table.targetKind} = 'SESSION' and ${table.sessionId} is not null and ${table.calendarEventId} is null) or (${table.type} = 'RECONCILE' and ((${table.targetKind} = 'GLOBAL' and ${table.sessionId} is null and ${table.calendarEventId} is null) or (${table.targetKind} = 'SESSION' and ${table.sessionId} is not null and ${table.calendarEventId} is null) or (${table.targetKind} = 'CALENDAR' and ${table.sessionId} is null and ${table.calendarEventId} is not null)))`,
    ),
    fingerprintCheck: check(
      'capture_commands_fingerprint_check',
      sql`${table.requestFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    idempotencyKeyCheck: check(
      'capture_commands_idempotency_key_check',
      sql`${table.idempotencyKey} = btrim(${table.idempotencyKey}) and length(${table.idempotencyKey}) between 8 and 128`,
    ),
    actorCheck: check(
      'capture_commands_actor_check',
      sql`(${table.actorKind} = 'SYSTEM' and ${table.actorMembershipIdSnapshot} is null and ${table.actorUserIdSnapshot} is null) or (${table.actorKind} = 'USER' and ${table.actorMembershipIdSnapshot} is not null and ${table.actorUserIdSnapshot} is not null)`,
    ),
    cancelActorCheck: check(
      'capture_commands_cancel_actor_check',
      sql`${table.type} <> 'CANCEL' or (${table.targetKind} = 'SESSION' and ${table.actorKind} = 'USER') or (${table.targetKind} = 'CALENDAR' and ${table.actorKind} = 'SYSTEM')`,
    ),
    payloadVersionCheck: check(
      'capture_commands_payload_version_check',
      sql`${table.payloadVersion} > 0`,
    ),
    payloadObjectCheck: check(
      'capture_commands_payload_object_check',
      sql`jsonb_typeof(${table.requestPayload}) = 'object'`,
    ),
    payloadSecretCheck: check(
      'capture_commands_payload_secret_check',
      sql`not public.capture_command_payload_contains_secret_key(${table.requestPayload})`,
    ),
    attemptCheck: check(
      'capture_commands_attempt_check',
      sql`${table.attemptCount} >= 0 and ${table.maxAttempts} > 0 and ${table.attemptCount} <= ${table.maxAttempts}`,
    ),
    leaseGenerationCheck: check(
      'capture_commands_lease_generation_check',
      sql`${table.leaseGeneration} >= 0`,
    ),
    processingLeaseCheck: check(
      'capture_commands_processing_lease_check',
      sql`${table.status} <> 'PROCESSING' or (${table.leaseGeneration} > 0 and ${table.leaseExpiresAt} is not null and ${table.nextRunAt} is null and ${table.processedAt} is null)`,
    ),
    processedStatusCheck: check(
      'capture_commands_processed_status_check',
      sql`(${table.status} in ('PENDING', 'RETRY_PENDING') and ${table.nextRunAt} is not null and ${table.leaseExpiresAt} is null and ${table.processedAt} is null) or (${table.status} = 'PROCESSING' and ${table.nextRunAt} is null and ${table.leaseExpiresAt} is not null and ${table.processedAt} is null) or (${table.status} in ('SUCCEEDED', 'DEAD_LETTERED', 'CANCELLED') and ${table.nextRunAt} is null and ${table.leaseExpiresAt} is null and ${table.processedAt} is not null)`,
    ),
    errorCodeCheck: check(
      'capture_commands_error_code_check',
      sql`${table.lastErrorCode} is null or ${table.lastErrorCode} in ('RECALL_RATE_LIMIT', 'RECALL_UNAVAILABLE', 'RECALL_AUTH', 'INVALID_TARGET', 'LEASE_EXHAUSTED', 'INTERNAL_RETRYABLE', 'INTERNAL_FATAL')`,
    ),
  }),
);

/**
 * The single fenced owner of an occurrence. High-frequency heartbeats update
 * this row conditionally; audit events intentionally exclude heartbeats.
 */
export const meetingCaptureOwnerships = pgTable(
  'meeting_capture_ownerships',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    occurrenceId: text('occurrence_id').notNull(),
    canonicalTargetSha256: text('canonical_target_sha256').notNull(),
    state: meetingCaptureOwnershipStateEnum('state').notNull(),
    ownerMode: meetingCaptureOwnerModeEnum('owner_mode').notNull(),
    ownerSurface: meetingCaptureSurfaceEnum('owner_surface').notNull(),
    ownerUserIdSnapshot: text('owner_user_id_snapshot'),
    ownerInstallationIdSha256: text('owner_installation_id_sha256'),
    botSessionId: text('bot_session_id'),
    localMeetingId: text('local_meeting_id'),
    generation: integer('generation').notNull(),
    leaseTokenSha256: text('lease_token_sha256'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_ownerships_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    occurrenceUidx: uniqueIndex('capture_ownerships_org_occurrence_uidx').on(
      table.organizationId,
      table.occurrenceId,
    ),
    botSessionUidx: uniqueIndex('capture_ownerships_org_bot_session_uidx')
      .on(table.organizationId, table.botSessionId)
      .where(sql`${table.botSessionId} is not null`),
    localMeetingUidx: uniqueIndex('capture_ownerships_org_local_meeting_uidx')
      .on(table.organizationId, table.localMeetingId)
      .where(sql`${table.localMeetingId} is not null`),
    liveTargetUidx: uniqueIndex('capture_ownerships_org_live_target_uidx')
      .on(table.organizationId, table.canonicalTargetSha256)
      .where(sql`${table.state} in ('CLAIMED', 'ACTIVE', 'RELEASING')`),
    leaseRecoveryIdx: index('capture_ownerships_lease_recovery_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.state} in ('RESERVED', 'CLAIMED', 'ACTIVE', 'RELEASING')`),
    occurrenceTenantTargetFk: foreignKey({
      columns: [table.occurrenceId, table.organizationId, table.canonicalTargetSha256],
      foreignColumns: [
        meetingCaptureOccurrences.id,
        meetingCaptureOccurrences.organizationId,
        meetingCaptureOccurrences.canonicalTargetSha256,
      ],
      name: 'capture_ownerships_occurrence_tenant_target_fk',
    }).onDelete('restrict'),
    botSessionTenantFk: foreignKey({
      columns: [table.botSessionId, table.organizationId, table.occurrenceId],
      foreignColumns: [
        meetingCaptureSessions.id,
        meetingCaptureSessions.organizationId,
        meetingCaptureSessions.occurrenceId,
      ],
      name: 'capture_ownerships_bot_session_tenant_fk',
    }).onDelete('restrict'),
    localMeetingTenantFk: foreignKey({
      columns: [table.localMeetingId, table.organizationId, table.occurrenceId],
      foreignColumns: [meetings.id, meetings.organizationId, meetings.captureOccurrenceId],
      name: 'capture_ownerships_local_meeting_tenant_fk',
    }).onDelete('restrict'),
    targetHashCheck: check(
      'capture_ownerships_target_hash_check',
      sql`${table.canonicalTargetSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    installationHashCheck: check(
      'capture_ownerships_installation_hash_check',
      sql`${table.ownerInstallationIdSha256} is null or ${table.ownerInstallationIdSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    generationCheck: check('capture_ownerships_generation_check', sql`${table.generation} > 0`),
    leaseHashCheck: check(
      'capture_ownerships_lease_hash_check',
      sql`${table.leaseTokenSha256} is null or ${table.leaseTokenSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    modeLinkCheck: check(
      'capture_ownerships_mode_link_check',
      sql`(${table.ownerMode} = 'BOT' and ${table.localMeetingId} is null) or (${table.ownerMode} = 'LOCAL_SYSTEM_AUDIO' and ${table.botSessionId} is null)`,
    ),
    surfaceModeCheck: check(
      'capture_ownerships_surface_mode_check',
      sql`(${table.ownerMode} = 'BOT' and ${table.ownerSurface} in ('WEB', 'DESKTOP', 'BROWSER_EXTENSION', 'AUTOMATION')) or (${table.ownerMode} = 'LOCAL_SYSTEM_AUDIO' and ${table.ownerSurface} in ('DESKTOP', 'LEGACY'))`,
    ),
    activeLinkCheck: check(
      'capture_ownerships_active_link_check',
      sql`${table.state} not in ('ACTIVE', 'RELEASING', 'COMPLETED') or (${table.ownerMode} = 'BOT' and ${table.botSessionId} is not null) or (${table.ownerMode} = 'LOCAL_SYSTEM_AUDIO' and ${table.localMeetingId} is not null)`,
    ),
    lifecycleLeaseCheck: check(
      'capture_ownerships_lifecycle_lease_check',
      sql`(${table.state} in ('RESERVED', 'CLAIMED', 'ACTIVE', 'RELEASING') and ${table.leaseTokenSha256} is not null and ${table.leaseExpiresAt} is not null and ${table.releasedAt} is null) or (${table.state} in ('COMPLETED', 'CANCELLED', 'EXPIRED') and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.releasedAt} is not null)`,
    ),
    heartbeatCheck: check(
      'capture_ownerships_heartbeat_check',
      sql`${table.heartbeatAt} is null or (${table.leaseExpiresAt} is not null and ${table.heartbeatAt} <= ${table.leaseExpiresAt}) or ${table.state} in ('COMPLETED', 'CANCELLED', 'EXPIRED')`,
    ),
    stateTimestampCheck: check(
      'capture_ownerships_state_timestamp_check',
      sql`(${table.state} = 'RESERVED' and ${table.claimedAt} is null and ${table.activatedAt} is null) or (${table.state} = 'CLAIMED' and ${table.claimedAt} is not null and ${table.activatedAt} is null) or (${table.state} = 'ACTIVE' and ${table.claimedAt} is not null and ${table.activatedAt} is not null) or (${table.state} = 'RELEASING' and ${table.claimedAt} is not null) or (${table.state} = 'COMPLETED' and ${table.claimedAt} is not null and ${table.activatedAt} is not null) or ${table.state} in ('CANCELLED', 'EXPIRED')`,
    ),
    timestampOrderCheck: check(
      'capture_ownerships_timestamp_order_check',
      sql`(${table.activatedAt} is null or (${table.claimedAt} is not null and ${table.activatedAt} >= ${table.claimedAt})) and (${table.heartbeatAt} is null or ${table.claimedAt} is null or ${table.heartbeatAt} >= ${table.claimedAt}) and (${table.leaseExpiresAt} is null or ${table.claimedAt} is null or ${table.leaseExpiresAt} >= ${table.claimedAt}) and (${table.releasedAt} is null or ${table.claimedAt} is null or ${table.releasedAt} >= ${table.claimedAt}) and (${table.releasedAt} is null or ${table.activatedAt} is null or ${table.releasedAt} >= ${table.activatedAt}) and (${table.releasedAt} is null or ${table.heartbeatAt} is null or ${table.releasedAt} >= ${table.heartbeatAt})`,
    ),
  }),
);

export const meetingCaptureOwnershipEvents = pgTable(
  'meeting_capture_ownership_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    occurrenceId: text('occurrence_id').notNull(),
    ownershipId: text('ownership_id'),
    generation: integer('generation').notNull(),
    action: text('action').notNull(),
    reasonCode: text('reason_code').notNull(),
    surfaceSnapshot: meetingCaptureSurfaceEnum('surface_snapshot').notNull(),
    ownerModeSnapshot: meetingCaptureOwnerModeEnum('owner_mode_snapshot'),
    decisionSourceSnapshot: meetingCaptureDecisionSourceEnum('decision_source_snapshot'),
    actorUserIdSnapshot: text('actor_user_id_snapshot'),
    actorInstallationIdSha256: text('actor_installation_id_sha256'),
    requestIdSnapshot: text('request_id_snapshot'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    occurrenceTimeIdx: index('capture_ownership_events_occurrence_time_idx').on(
      table.organizationId,
      table.occurrenceId,
      table.occurredAt,
    ),
    occurrenceTenantFk: foreignKey({
      columns: [table.occurrenceId, table.organizationId],
      foreignColumns: [meetingCaptureOccurrences.id, meetingCaptureOccurrences.organizationId],
      name: 'capture_ownership_events_occurrence_tenant_fk',
    }).onDelete('restrict'),
    ownershipTenantFk: foreignKey({
      columns: [table.ownershipId, table.organizationId],
      foreignColumns: [meetingCaptureOwnerships.id, meetingCaptureOwnerships.organizationId],
      name: 'capture_ownership_events_ownership_tenant_fk',
    }).onDelete('restrict'),
    generationCheck: check(
      'capture_ownership_events_generation_check',
      sql`${table.generation} > 0`,
    ),
    actionCheck: check(
      'capture_ownership_events_action_check',
      sql`${table.action} in ('RESERVED', 'CLAIMED', 'ACTIVATED', 'RELEASE_REQUESTED', 'RELEASED', 'EXPIRED', 'TAKEOVER', 'CONFLICT_REJECTED', 'COMPLETED', 'CANCELLED')`,
    ),
    reasonCheck: check(
      'capture_ownership_events_reason_check',
      sql`${table.reasonCode} in ('SURFACE_DEFAULT', 'USER_PREFERENCE', 'OCCURRENCE_OVERRIDE', 'ORGANIZATION_POLICY', 'LEGACY_COMPATIBILITY', 'USER_REQUESTED', 'LEASE_EXPIRED', 'PROVIDER_FAILED', 'STALE_GENERATION', 'OWNER_CONFLICT', 'MEETING_ENDED', 'ROLLOUT_DISABLED')`,
    ),
    snapshotLengthCheck: check(
      'capture_ownership_events_snapshot_length_check',
      sql`length(${table.action}) <= 40 and length(${table.reasonCode}) <= 64 and (${table.actorUserIdSnapshot} is null or length(${table.actorUserIdSnapshot}) <= 200) and (${table.requestIdSnapshot} is null or length(${table.requestIdSnapshot}) <= 200)`,
    ),
    installationHashCheck: check(
      'capture_ownership_events_installation_hash_check',
      sql`${table.actorInstallationIdSha256} is null or ${table.actorInstallationIdSha256} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export const meetingCaptureAttempts = pgTable(
  'meeting_capture_attempts',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    provider: text('provider').$type<CaptureProviderName>().notNull().default('recall'),
    providerAttemptId: text('provider_attempt_id'),
    /** Immutable BOT authority lineage; null for local/legacy capture attempts. */
    botAuthorityId: text('bot_authority_id'),
    botOccurrenceId: text('bot_occurrence_id'),
    botOwnershipGeneration: integer('bot_ownership_generation'),
    idempotencyKey: text('idempotency_key').notNull(),
    attemptNumber: integer('attempt_number').notNull(),
    status: meetingCaptureAttemptStatusEnum('status').notNull().default('CREATED'),
    rawStatusCode: text('raw_status_code').notNull().default('created'),
    rawStatusSubCode: text('raw_status_sub_code'),
    providerMetadata: jsonb('provider_metadata').$type<Record<string, string>>(),
    joinAt: timestamp('join_at', { withTimezone: true }),
    joinedAt: timestamp('joined_at', { withTimezone: true }),
    recordingStartedAt: timestamp('recording_started_at', { withTimezone: true }),
    callEndedAt: timestamp('call_ended_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    failureReason: text('failure_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_attempts_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    tenantSessionIdentityUnique: unique('capture_attempts_id_org_session_unique').on(
      table.id,
      table.organizationId,
      table.sessionId,
    ),
    sessionAttemptUidx: uniqueIndex('capture_attempts_session_number_uidx').on(
      table.sessionId,
      table.attemptNumber,
    ),
    providerAttemptUidx: uniqueIndex('capture_attempts_provider_attempt_uidx').on(
      table.provider,
      table.providerAttemptId,
    ),
    organizationIdempotencyUidx: uniqueIndex('capture_attempts_org_idempotency_uidx').on(
      table.organizationId,
      table.idempotencyKey,
    ),
    sessionStatusIdx: index('capture_attempts_session_status_idx').on(
      table.sessionId,
      table.status,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_attempts_session_tenant_fk',
    }).onDelete('cascade'),
    sessionBotOccurrenceTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId, table.botOccurrenceId],
      foreignColumns: [
        meetingCaptureSessions.id,
        meetingCaptureSessions.organizationId,
        meetingCaptureSessions.occurrenceId,
      ],
      name: 'capture_attempts_session_bot_occurrence_tenant_fk',
    }).onDelete('cascade'),
    botAuthorityFenceTenantFk: foreignKey({
      columns: [
        table.botAuthorityId,
        table.organizationId,
        table.botOccurrenceId,
        table.botOwnershipGeneration,
      ],
      foreignColumns: [
        meetingCaptureBotAuthorities.id,
        meetingCaptureBotAuthorities.organizationId,
        meetingCaptureBotAuthorities.occurrenceId,
        meetingCaptureBotAuthorities.generation,
      ],
      name: 'capture_attempts_bot_authority_fence_tenant_fk',
    }).onDelete('restrict'),
    providerCheck: check(
      'capture_attempts_provider_check',
      sql`length(trim(${table.provider})) > 0`,
    ),
    attemptNumberCheck: check('capture_attempts_number_check', sql`${table.attemptNumber} > 0`),
    rawStatusCheck: check(
      'capture_attempts_raw_status_check',
      sql`length(trim(${table.rawStatusCode})) > 0`,
    ),
    botAuthorityBindingCheck: check(
      'capture_attempts_bot_authority_binding_check',
      sql`(${table.botAuthorityId} is null and ${table.botOccurrenceId} is null and ${table.botOwnershipGeneration} is null) or (${table.botAuthorityId} is not null and ${table.botOccurrenceId} is not null and ${table.botOwnershipGeneration} > 0 and ${table.provider} = 'recall')`,
    ),
    providerMetadataSecretCheck: check(
      'capture_attempts_provider_metadata_secret_check',
      sql`${table.providerMetadata} is null or not public.capture_command_payload_contains_secret_key(${table.providerMetadata})`,
    ),
  }),
);

export const meetingCaptureWebhookEvents = pgTable(
  'meeting_capture_webhook_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    attemptId: text('attempt_id'),
    provider: text('provider').$type<CaptureProviderName>().notNull(),
    providerEventId: text('provider_event_id').notNull(),
    eventType: text('event_type').notNull(),
    rawStatusCode: text('raw_status_code'),
    rawStatusSubCode: text('raw_status_sub_code'),
    processingStatus: meetingCaptureWebhookStatusEnum('processing_status')
      .notNull()
      .default('RECEIVED'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    payloadSha256: text('payload_sha256').notNull(),
    signatureTimestamp: timestamp('signature_timestamp', { withTimezone: true }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    error: text('error'),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_webhooks_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    providerEventUidx: uniqueIndex('capture_webhooks_provider_event_uidx').on(
      table.provider,
      table.providerEventId,
    ),
    organizationStatusIdx: index('capture_webhooks_org_status_idx').on(
      table.organizationId,
      table.processingStatus,
    ),
    attemptIdx: index('capture_webhooks_attempt_idx').on(table.attemptId, table.occurredAt),
    processingReceivedIdx: index('capture_webhooks_processing_received_idx').on(
      table.processingStatus,
      table.receivedAt,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_webhooks_session_tenant_fk',
    }).onDelete('cascade'),
    attemptTenantFk: foreignKey({
      columns: [table.attemptId, table.organizationId],
      foreignColumns: [meetingCaptureAttempts.id, meetingCaptureAttempts.organizationId],
      name: 'capture_webhooks_attempt_tenant_fk',
    }).onDelete('cascade'),
    providerCheck: check(
      'capture_webhooks_provider_check',
      sql`length(trim(${table.provider})) > 0`,
    ),
    eventTypeCheck: check(
      'capture_webhooks_event_type_check',
      sql`length(trim(${table.eventType})) > 0`,
    ),
    payloadHashCheck: check(
      'capture_webhooks_payload_hash_check',
      sql`${table.payloadSha256} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export const meetingCaptureArtifacts = pgTable(
  'meeting_capture_artifacts',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    webhookEventId: text('webhook_event_id'),
    provider: text('provider').$type<CaptureProviderName>().notNull(),
    providerArtifactId: text('provider_artifact_id').notNull(),
    providerRecordingId: text('provider_recording_id'),
    type: meetingCaptureArtifactTypeEnum('type').notNull(),
    status: meetingCaptureArtifactStatusEnum('status').notNull().default('PENDING'),
    rawStatusCode: text('raw_status_code').notNull(),
    rawStatusSubCode: text('raw_status_sub_code'),
    providerDownloadUrl: text('provider_download_url'),
    providerExpiresAt: timestamp('provider_expires_at', { withTimezone: true }),
    storageKey: text('storage_key'),
    mimeType: text('mime_type'),
    byteSize: integer('byte_size'),
    sha256: text('sha256'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    availableAt: timestamp('available_at', { withTimezone: true }),
    ingestedAt: timestamp('ingested_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantSessionAttemptIdentityUnique: unique(
      'capture_artifacts_id_org_session_attempt_unique',
    ).on(table.id, table.organizationId, table.sessionId, table.attemptId),
    tenantRecordingIdentityUnique: unique(
      'capture_artifacts_id_org_session_attempt_recording_unique',
    ).on(
      table.id,
      table.organizationId,
      table.sessionId,
      table.attemptId,
      table.providerRecordingId,
    ),
    providerArtifactUidx: uniqueIndex('capture_artifacts_provider_artifact_uidx').on(
      table.provider,
      table.providerArtifactId,
    ),
    sessionTypeIdx: index('capture_artifacts_session_type_idx').on(table.sessionId, table.type),
    attemptStatusIdx: index('capture_artifacts_attempt_status_idx').on(
      table.attemptId,
      table.status,
    ),
    statusExpiryIdx: index('capture_artifacts_status_expiry_idx').on(
      table.status,
      table.providerExpiresAt,
    ),
    reconciliationIdx: index('capture_artifacts_reconciliation_idx').on(
      table.status,
      table.updatedAt,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_artifacts_session_tenant_fk',
    }).onDelete('cascade'),
    attemptTenantFk: foreignKey({
      columns: [table.attemptId, table.organizationId],
      foreignColumns: [meetingCaptureAttempts.id, meetingCaptureAttempts.organizationId],
      name: 'capture_artifacts_attempt_tenant_fk',
    }).onDelete('cascade'),
    webhookTenantFk: foreignKey({
      columns: [table.webhookEventId, table.organizationId],
      foreignColumns: [meetingCaptureWebhookEvents.id, meetingCaptureWebhookEvents.organizationId],
      name: 'capture_artifacts_webhook_tenant_fk',
    }).onDelete('restrict'),
    providerCheck: check(
      'capture_artifacts_provider_check',
      sql`length(trim(${table.provider})) > 0`,
    ),
    rawStatusCheck: check(
      'capture_artifacts_raw_status_check',
      sql`length(trim(${table.rawStatusCode})) > 0`,
    ),
    byteSizeCheck: check(
      'capture_artifacts_byte_size_check',
      sql`${table.byteSize} is null or ${table.byteSize} >= 0`,
    ),
    sha256Check: check(
      'capture_artifacts_sha256_check',
      sql`${table.sha256} is null or ${table.sha256} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

/**
 * Durable metering claims. The tenant/session/event key is the concurrency
 * boundary, so webhook retries cannot increment aggregate counters twice.
 * Capture is metered but intentionally uncapped until pricing is configured.
 */
export const meetingCaptureUsageEvents = pgTable(
  'meeting_capture_usage_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    eventKey: text('event_key').notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionEventUidx: uniqueIndex('capture_usage_session_event_uidx').on(
      table.organizationId,
      table.sessionId,
      table.eventKey,
    ),
    organizationOccurredIdx: index('capture_usage_org_occurred_idx').on(
      table.organizationId,
      table.occurredAt,
    ),
    sessionTenantFk: foreignKey({
      columns: [table.sessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'capture_usage_session_tenant_fk',
    }).onDelete('restrict'),
    eventKeyCheck: check('capture_usage_event_key_check', sql`length(trim(${table.eventKey})) > 0`),
    durationCheck: check('capture_usage_duration_check', sql`${table.durationMinutes} >= 0`),
  }),
);

export const meetingNotes = pgTable(
  'meeting_notes',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id').notNull(),
    captureSessionId: text('capture_session_id'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    status: meetingNoteStatusEnum('status').notNull().default('DRAFT'),
    title: text('title'),
    content: text('content').notNull().default(''),
    document: jsonb('document').$type<MeetingNoteDocument>(),
    provenance: jsonb('provenance').$type<Record<string, unknown>>(),
    idempotencyKey: text('idempotency_key').notNull(),
    version: integer('version').notNull().default(1),
    generatedAt: timestamp('generated_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    organizationIdempotencyUidx: uniqueIndex('meeting_notes_org_idempotency_uidx').on(
      table.organizationId,
      table.idempotencyKey,
    ),
    meetingVersionUidx: uniqueIndex('meeting_notes_meeting_version_uidx').on(
      table.meetingId,
      table.version,
    ),
    meetingStatusIdx: index('meeting_notes_meeting_status_idx').on(table.meetingId, table.status),
    meetingTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'meeting_notes_meeting_tenant_fk',
    }).onDelete('restrict'),
    sessionTenantFk: foreignKey({
      columns: [table.captureSessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'meeting_notes_capture_session_tenant_fk',
    }).onDelete('restrict'),
    versionCheck: check('meeting_notes_version_check', sql`${table.version} > 0`),
  }),
);

export const meetingUserNotes = pgTable(
  'meeting_user_notes',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    content: text('content').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    meetingUserUidx: uniqueIndex('meeting_user_notes_meeting_user_uidx').on(
      table.meetingId,
      table.userId,
    ),
    organizationUserIdx: index('meeting_user_notes_org_user_idx').on(
      table.organizationId,
      table.userId,
    ),
    meetingTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'meeting_user_notes_meeting_tenant_fk',
    }).onDelete('cascade'),
  }),
);

export const meetingCapturePoliciesRelations = relations(
  meetingCapturePolicies,
  ({ one, many }) => ({
    organization: one(organizations, {
      fields: [meetingCapturePolicies.organizationId],
      references: [organizations.id],
    }),
    user: one(users, { fields: [meetingCapturePolicies.userId], references: [users.id] }),
    consentReceipts: many(meetingCaptureConsentReceipts),
    sessions: many(meetingCaptureSessions),
  }),
);

export const meetingCaptureConsentReceiptsRelations = relations(
  meetingCaptureConsentReceipts,
  ({ one, many }) => ({
    organization: one(organizations, {
      fields: [meetingCaptureConsentReceipts.organizationId],
      references: [organizations.id],
    }),
    user: one(users, {
      fields: [meetingCaptureConsentReceipts.userId],
      references: [users.id],
    }),
    policy: one(meetingCapturePolicies, {
      fields: [meetingCaptureConsentReceipts.policyId],
      references: [meetingCapturePolicies.id],
    }),
    sessions: many(meetingCaptureSessions),
  }),
);

export const meetingCaptureSessionsRelations = relations(
  meetingCaptureSessions,
  ({ one, many }) => ({
    organization: one(organizations, {
      fields: [meetingCaptureSessions.organizationId],
      references: [organizations.id],
    }),
    creator: one(users, { fields: [meetingCaptureSessions.createdBy], references: [users.id] }),
    policy: one(meetingCapturePolicies, {
      fields: [meetingCaptureSessions.policyId],
      references: [meetingCapturePolicies.id],
    }),
    consentReceipt: one(meetingCaptureConsentReceipts, {
      fields: [meetingCaptureSessions.consentReceiptId],
      references: [meetingCaptureConsentReceipts.id],
    }),
    calendarEvent: one(calendarEvents, {
      fields: [meetingCaptureSessions.calendarEventId],
      references: [calendarEvents.id],
    }),
    meeting: one(meetings, {
      fields: [meetingCaptureSessions.meetingId],
      references: [meetings.id],
    }),
    attempts: many(meetingCaptureAttempts),
    commands: many(meetingCaptureCommands),
    webhookEvents: many(meetingCaptureWebhookEvents),
    artifacts: many(meetingCaptureArtifacts),
    usageEvents: many(meetingCaptureUsageEvents),
    notes: many(meetingNotes),
  }),
);

export const meetingCaptureCommandsRelations = relations(meetingCaptureCommands, ({ one }) => ({
  organization: one(organizations, {
    fields: [meetingCaptureCommands.organizationId],
    references: [organizations.id],
  }),
  session: one(meetingCaptureSessions, {
    fields: [meetingCaptureCommands.sessionId],
    references: [meetingCaptureSessions.id],
  }),
  calendarEvent: one(calendarEvents, {
    fields: [meetingCaptureCommands.calendarEventId],
    references: [calendarEvents.id],
  }),
}));

export const meetingCaptureAttemptsRelations = relations(
  meetingCaptureAttempts,
  ({ one, many }) => ({
    session: one(meetingCaptureSessions, {
      fields: [meetingCaptureAttempts.sessionId],
      references: [meetingCaptureSessions.id],
    }),
    webhookEvents: many(meetingCaptureWebhookEvents),
    artifacts: many(meetingCaptureArtifacts),
  }),
);

export const meetingCaptureWebhookEventsRelations = relations(
  meetingCaptureWebhookEvents,
  ({ one, many }) => ({
    session: one(meetingCaptureSessions, {
      fields: [meetingCaptureWebhookEvents.sessionId],
      references: [meetingCaptureSessions.id],
    }),
    attempt: one(meetingCaptureAttempts, {
      fields: [meetingCaptureWebhookEvents.attemptId],
      references: [meetingCaptureAttempts.id],
    }),
    artifacts: many(meetingCaptureArtifacts),
  }),
);

export const meetingCaptureArtifactsRelations = relations(meetingCaptureArtifacts, ({ one }) => ({
  session: one(meetingCaptureSessions, {
    fields: [meetingCaptureArtifacts.sessionId],
    references: [meetingCaptureSessions.id],
  }),
  attempt: one(meetingCaptureAttempts, {
    fields: [meetingCaptureArtifacts.attemptId],
    references: [meetingCaptureAttempts.id],
  }),
  webhookEvent: one(meetingCaptureWebhookEvents, {
    fields: [meetingCaptureArtifacts.webhookEventId],
    references: [meetingCaptureWebhookEvents.id],
  }),
}));

export const meetingCaptureUsageEventsRelations = relations(
  meetingCaptureUsageEvents,
  ({ one }) => ({
    organization: one(organizations, {
      fields: [meetingCaptureUsageEvents.organizationId],
      references: [organizations.id],
    }),
    session: one(meetingCaptureSessions, {
      fields: [meetingCaptureUsageEvents.sessionId],
      references: [meetingCaptureSessions.id],
    }),
  }),
);

export const meetingNotesRelations = relations(meetingNotes, ({ one }) => ({
  organization: one(organizations, {
    fields: [meetingNotes.organizationId],
    references: [organizations.id],
  }),
  meeting: one(meetings, { fields: [meetingNotes.meetingId], references: [meetings.id] }),
  captureSession: one(meetingCaptureSessions, {
    fields: [meetingNotes.captureSessionId],
    references: [meetingCaptureSessions.id],
  }),
  creator: one(users, { fields: [meetingNotes.createdBy], references: [users.id] }),
}));

export const meetingUserNotesRelations = relations(meetingUserNotes, ({ one }) => ({
  organization: one(organizations, {
    fields: [meetingUserNotes.organizationId],
    references: [organizations.id],
  }),
  meeting: one(meetings, { fields: [meetingUserNotes.meetingId], references: [meetings.id] }),
  user: one(users, { fields: [meetingUserNotes.userId], references: [users.id] }),
}));

export type MeetingCapturePolicy = typeof meetingCapturePolicies.$inferSelect;
export type MeetingCaptureConsentReceipt = typeof meetingCaptureConsentReceipts.$inferSelect;
export type MeetingCaptureSession = typeof meetingCaptureSessions.$inferSelect;
export type MeetingCaptureCommand = typeof meetingCaptureCommands.$inferSelect;
export type MeetingCaptureOwnership = typeof meetingCaptureOwnerships.$inferSelect;
export type MeetingCaptureBotAuthority = typeof meetingCaptureBotAuthorities.$inferSelect;
export type MeetingCaptureOwnershipEvent = typeof meetingCaptureOwnershipEvents.$inferSelect;
export type MeetingCaptureAttempt = typeof meetingCaptureAttempts.$inferSelect;
export type MeetingCaptureWebhookEvent = typeof meetingCaptureWebhookEvents.$inferSelect;
export type MeetingCaptureArtifact = typeof meetingCaptureArtifacts.$inferSelect;
export type MeetingCaptureUsageEvent = typeof meetingCaptureUsageEvents.$inferSelect;
export type MeetingNote = typeof meetingNotes.$inferSelect;
export type MeetingUserNote = typeof meetingUserNotes.$inferSelect;
export type NewMeetingUserNote = typeof meetingUserNotes.$inferInsert;
