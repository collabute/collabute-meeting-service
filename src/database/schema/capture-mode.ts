import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { members, organizations, users } from './auth';
import { calendarEvents } from './calendar';
import {
  meetingCaptureDecisionSourceEnum,
  meetingCapturePlatformEnum,
  meetingCapturePreferredModeEnum,
  meetingCaptureSurfaceEnum,
} from './enums';
import { createId } from './utils';

/**
 * Gateway-owned provenance for the WorkOS session that selected a capture
 * surface. Only a SHA-256 of the verified WorkOS sid is persisted. The auth
 * layer will populate this in a later rollout; legacy sessions have no row.
 */
export const meetingCaptureClientSessions = pgTable(
  'meeting_capture_client_sessions',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    sessionSidSha256: text('session_sid_sha256').notNull(),
    surface: meetingCaptureSurfaceEnum('surface').notNull(),
    installationIdSha256: text('installation_id_sha256'),
    membershipId: text('membership_id'),
    userId: text('user_id'),
    organizationId: text('organization_id'),
    membershipIdSnapshot: text('membership_id_snapshot').notNull(),
    userIdSnapshot: text('user_id_snapshot').notNull(),
    organizationIdSnapshot: text('organization_id_snapshot').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sidUidx: uniqueIndex('capture_client_sessions_sid_hash_uidx').on(table.sessionSidSha256),
    organizationUserIdx: index('capture_client_sessions_org_user_idx').on(
      table.organizationId,
      table.userId,
    ),
    expiryIdx: index('capture_client_sessions_expiry_idx').on(table.expiresAt, table.revokedAt),
    membershipTenantFk: foreignKey({
      columns: [table.membershipId, table.organizationId, table.userId],
      foreignColumns: [members.id, members.organizationId, members.userId],
      name: 'capture_client_sessions_membership_tenant_fk',
    }).onDelete('set null'),
    sidHashCheck: check(
      'capture_client_sessions_sid_hash_check',
      sql`${table.sessionSidSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    installationHashCheck: check(
      'capture_client_sessions_installation_hash_check',
      sql`${table.installationIdSha256} is null or ${table.installationIdSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    surfaceCheck: check(
      'capture_client_sessions_surface_check',
      sql`${table.surface} in ('WEB', 'DESKTOP', 'LEGACY')`,
    ),
    desktopInstallationCheck: check(
      'capture_client_sessions_desktop_installation_check',
      sql`(${table.surface} = 'DESKTOP' and ${table.installationIdSha256} is not null) or (${table.surface} in ('WEB', 'LEGACY') and ${table.installationIdSha256} is null)`,
    ),
    lifetimeCheck: check(
      'capture_client_sessions_lifetime_check',
      sql`${table.expiresAt} > ${table.issuedAt} and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.issuedAt})`,
    ),
    liveSnapshotCheck: check(
      'capture_client_sessions_live_snapshot_check',
      sql`(${table.membershipId} is null and ${table.organizationId} is null and ${table.userId} is null) or (${table.membershipId} = ${table.membershipIdSnapshot} and ${table.organizationId} = ${table.organizationIdSnapshot} and ${table.userId} = ${table.userIdSnapshot})`,
    ),
    versionCheck: check('capture_client_sessions_version_check', sql`${table.version} > 0`),
  }),
);

/**
 * A browser companion is deliberately a separate, revocable device from the
 * WorkOS browser session that pairs it.  The plaintext credential is returned
 * exactly once to the extension; the database only retains a SHA-256 hash.
 */
export const browserCompanionInstallations = pgTable(
  'browser_companion_installations',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    membershipId: text('membership_id').notNull(),
    credentialSha256: text('credential_sha256'),
    extensionVersion: text('extension_version'),
    pairedAt: timestamp('paired_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    credentialUidx: uniqueIndex('browser_companion_installations_credential_uidx').on(
      table.credentialSha256,
    ),
    tenantIdentityUidx: uniqueIndex('browser_companion_installations_id_org_uidx').on(
      table.id,
      table.organizationId,
    ),
    organizationUserIdx: index('browser_companion_installations_org_user_idx').on(
      table.organizationId,
      table.userId,
      table.revokedAt,
    ),
    // A dashboard account has one authoritative browser companion. Re-pairing
    // replaces it rather than leaving undiscoverable credentials active.
    currentUserUidx: uniqueIndex('browser_companion_installations_current_user_uidx')
      .on(table.organizationId, table.userId)
      .where(sql`${table.revokedAt} is null`),
    membershipTenantFk: foreignKey({
      columns: [table.membershipId, table.organizationId, table.userId],
      foreignColumns: [members.id, members.organizationId, members.userId],
      name: 'browser_companion_installations_membership_tenant_fk',
    }).onDelete('cascade'),
    credentialHashCheck: check(
      'browser_companion_installations_credential_hash_check',
      sql`${table.credentialSha256} is null or ${table.credentialSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    pairedCredentialCheck: check(
      'browser_companion_installations_paired_credential_check',
      sql`(${table.revokedAt} is not null and ${table.credentialSha256} is null) or (${table.revokedAt} is null and ${table.pairedAt} is null and ${table.credentialSha256} is null) or (${table.revokedAt} is null and ${table.pairedAt} is not null and ${table.credentialSha256} is not null)`,
    ),
    versionCheck: check('browser_companion_installations_version_check', sql`${table.version} > 0`),
  }),
);

/** A short-lived, one-time code created in the dashboard and consumed by an extension. */
export const browserCompanionPairings = pgTable(
  'browser_companion_pairings',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    installationId: text('installation_id').notNull(),
    organizationId: text('organization_id').notNull(),
    userId: text('user_id').notNull(),
    codeSha256: text('code_sha256').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    codeUidx: uniqueIndex('browser_companion_pairings_code_uidx').on(table.codeSha256),
    expiryIdx: index('browser_companion_pairings_expiry_idx').on(table.expiresAt, table.consumedAt),
    installationTenantFk: foreignKey({
      columns: [table.installationId, table.organizationId],
      foreignColumns: [browserCompanionInstallations.id, browserCompanionInstallations.organizationId],
      name: 'browser_companion_pairings_installation_tenant_fk',
    }).onDelete('cascade'),
    codeHashCheck: check(
      'browser_companion_pairings_code_hash_check',
      sql`${table.codeSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    expiryCheck: check(
      'browser_companion_pairings_expiry_check',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  }),
);

export const meetingCapturePreferences = pgTable(
  'meeting_capture_preferences',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    membershipId: text('membership_id').notNull(),
    webMode: meetingCapturePreferredModeEnum('web_mode').notNull().default('BOT'),
    desktopMode: meetingCapturePreferredModeEnum('desktop_mode')
      .notNull()
      .default('LOCAL_SYSTEM_AUDIO'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_preferences_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    organizationUserUidx: uniqueIndex('capture_preferences_org_user_uidx').on(
      table.organizationId,
      table.userId,
    ),
    membershipTenantFk: foreignKey({
      columns: [table.membershipId, table.organizationId, table.userId],
      foreignColumns: [members.id, members.organizationId, members.userId],
      name: 'capture_preferences_membership_tenant_fk',
    }).onDelete('cascade'),
    webModeCheck: check(
      'capture_preferences_web_mode_check',
      sql`${table.webMode} in ('BOT', 'DISABLED')`,
    ),
    versionCheck: check('capture_preferences_version_check', sql`${table.version} > 0`),
  }),
);

export const meetingCaptureModeControls = pgTable(
  'meeting_capture_mode_controls',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    allowWebBot: boolean('allow_web_bot').notNull().default(true),
    allowDesktopBot: boolean('allow_desktop_bot').notNull().default(false),
    allowDesktopLocal: boolean('allow_desktop_local').notNull().default(true),
    allowCalendarAutomation: boolean('allow_calendar_automation').notNull().default(false),
    forcedWebMode: meetingCapturePreferredModeEnum('forced_web_mode'),
    forcedDesktopMode: meetingCapturePreferredModeEnum('forced_desktop_mode'),
    webBotRolloutPercent: integer('web_bot_rollout_percent').notNull().default(100),
    desktopBotRolloutPercent: integer('desktop_bot_rollout_percent').notNull().default(0),
    ownershipEnforcementPercent: integer('ownership_enforcement_percent').notNull().default(0),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_mode_controls_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    organizationUidx: uniqueIndex('capture_mode_controls_org_uidx').on(table.organizationId),
    forcedWebModeCheck: check(
      'capture_mode_controls_forced_web_mode_check',
      sql`${table.forcedWebMode} is null or ${table.forcedWebMode} in ('BOT', 'DISABLED')`,
    ),
    rolloutCheck: check(
      'capture_mode_controls_rollout_check',
      sql`${table.webBotRolloutPercent} between 0 and 100 and ${table.desktopBotRolloutPercent} between 0 and 100 and ${table.ownershipEnforcementPercent} between 0 and 100`,
    ),
    forcedAllowedCheck: check(
      'capture_mode_controls_forced_allowed_check',
      sql`(${table.forcedWebMode} <> 'BOT' or ${table.allowWebBot}) and (${table.forcedDesktopMode} <> 'BOT' or ${table.allowDesktopBot}) and (${table.forcedDesktopMode} <> 'LOCAL_SYSTEM_AUDIO' or ${table.allowDesktopLocal})`,
    ),
    versionCheck: check('capture_mode_controls_version_check', sql`${table.version} > 0`),
  }),
);

/** One normalized Meet/Zoom occurrence shared by all matching calendar copies in a tenant. */
export const meetingCaptureOccurrences = pgTable(
  'meeting_capture_occurrences',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    occurrenceKeySha256: text('occurrence_key_sha256').notNull(),
    canonicalTargetSha256: text('canonical_target_sha256').notNull(),
    platform: meetingCapturePlatformEnum('platform').notNull(),
    scheduledAnchor: timestamp('scheduled_anchor', { withTimezone: true }).notNull(),
    scheduledAnchorBucket: integer('scheduled_anchor_bucket').notNull(),
    desiredMode: meetingCapturePreferredModeEnum('desired_mode').notNull(),
    decisionSource: meetingCaptureDecisionSourceEnum('decision_source').notNull(),
    decisionVersion: integer('decision_version').notNull().default(1),
    preferenceVersionSnapshot: integer('preference_version_snapshot'),
    policyVersionSnapshot: integer('policy_version_snapshot'),
    createdByUserIdSnapshot: text('created_by_user_id_snapshot'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdentityUnique: unique('capture_occurrences_id_org_unique').on(
      table.id,
      table.organizationId,
    ),
    tenantTargetIdentityUnique: unique('capture_occurrences_id_org_target_unique').on(
      table.id,
      table.organizationId,
      table.canonicalTargetSha256,
    ),
    organizationOccurrenceUidx: uniqueIndex('capture_occurrences_org_key_uidx').on(
      table.organizationId,
      table.occurrenceKeySha256,
    ),
    organizationTargetAnchorIdx: index('capture_occurrences_org_target_anchor_idx').on(
      table.organizationId,
      table.canonicalTargetSha256,
      table.scheduledAnchor,
    ),
    keyHashCheck: check(
      'capture_occurrences_key_hash_check',
      sql`${table.occurrenceKeySha256} ~ '^[0-9a-f]{64}$'`,
    ),
    targetHashCheck: check(
      'capture_occurrences_target_hash_check',
      sql`${table.canonicalTargetSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    anchorBucketCheck: check(
      'capture_occurrences_anchor_bucket_check',
      sql`${table.scheduledAnchorBucket} >= 0 and ${table.scheduledAnchorBucket} = floor(extract(epoch from ${table.scheduledAnchor}) / 300)`,
    ),
    versionCheck: check(
      'capture_occurrences_version_check',
      sql`${table.decisionVersion} > 0 and (${table.preferenceVersionSnapshot} is null or ${table.preferenceVersionSnapshot} > 0) and (${table.policyVersionSnapshot} is null or ${table.policyVersionSnapshot} > 0)`,
    ),
    legacyDecisionCheck: check(
      'capture_occurrences_legacy_decision_check',
      sql`${table.decisionSource} <> 'LEGACY' or ${table.desiredMode} <> 'BOT'`,
    ),
  }),
);

export const meetingCaptureOccurrenceCalendarEvents = pgTable(
  'meeting_capture_occurrence_calendar_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull(),
    occurrenceId: text('occurrence_id').notNull(),
    calendarEventId: text('calendar_event_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    organizationCalendarUidx: uniqueIndex('capture_occurrence_calendar_org_event_uidx').on(
      table.organizationId,
      table.calendarEventId,
    ),
    occurrenceCalendarUidx: uniqueIndex('capture_occurrence_calendar_occurrence_event_uidx').on(
      table.occurrenceId,
      table.calendarEventId,
    ),
    calendarTenantOccurrenceUnique: unique('capture_occurrence_calendar_event_org_occ_unique').on(
      table.calendarEventId,
      table.organizationId,
      table.occurrenceId,
    ),
    occurrenceTenantFk: foreignKey({
      columns: [table.occurrenceId, table.organizationId],
      foreignColumns: [meetingCaptureOccurrences.id, meetingCaptureOccurrences.organizationId],
      name: 'capture_occurrence_calendar_occurrence_tenant_fk',
    }).onDelete('restrict'),
    calendarTenantFk: foreignKey({
      columns: [table.calendarEventId, table.organizationId],
      foreignColumns: [calendarEvents.id, calendarEvents.organizationId],
      name: 'capture_occurrence_calendar_event_tenant_fk',
    }).onDelete('restrict'),
  }),
);

export type MeetingCaptureClientSession = typeof meetingCaptureClientSessions.$inferSelect;
export type BrowserCompanionInstallation = typeof browserCompanionInstallations.$inferSelect;
export type BrowserCompanionPairing = typeof browserCompanionPairings.$inferSelect;
export type MeetingCapturePreference = typeof meetingCapturePreferences.$inferSelect;
export type MeetingCaptureModeControl = typeof meetingCaptureModeControls.$inferSelect;
export type MeetingCaptureOccurrence = typeof meetingCaptureOccurrences.$inferSelect;
