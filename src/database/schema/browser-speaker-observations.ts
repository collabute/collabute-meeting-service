import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { organizations, users } from './auth';
import { browserCompanionInstallations } from './capture-mode';
import { meetingCaptureSessions } from './meeting-capture';
import { meetings } from './meetings';
import { createId } from './utils';

export const browserSpeakerObservationSessions = pgTable(
  'browser_speaker_observation_sessions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    installationId: text('installation_id').notNull(),
    meetingUrl: text('meeting_url').notNull(),
    canonicalTargetSha256: text('canonical_target_sha256').notNull(),
    localMeetingId: text('local_meeting_id'),
    detectorVersion: text('detector_version').notNull(),
    lastParticipantCount: integer('last_participant_count'),
    lastActiveSpeakerAt: timestamp('last_active_speaker_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    lastObservedAt: timestamp('last_observed_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    boundAt: timestamp('bound_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantUidx: uniqueIndex('browser_speaker_observation_sessions_tenant_uidx').on(
      table.id,
      table.organizationId,
    ),
    userActiveIdx: index('browser_speaker_observation_sessions_user_active_idx').on(
      table.organizationId,
      table.userId,
      table.endedAt,
      table.lastObservedAt,
    ),
    localMeetingIdx: index('browser_speaker_observation_sessions_local_meeting_idx').on(
      table.localMeetingId,
    ),
    expiryIdx: index('browser_speaker_observation_sessions_expiry_idx').on(table.expiresAt),
    installationTenantFk: foreignKey({
      columns: [table.installationId, table.organizationId],
      foreignColumns: [
        browserCompanionInstallations.id,
        browserCompanionInstallations.organizationId,
      ],
      name: 'browser_speaker_observation_sessions_installation_tenant_fk',
    }).onDelete('cascade'),
    localMeetingTenantFk: foreignKey({
      columns: [table.localMeetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'browser_speaker_observation_sessions_local_meeting_tenant_fk',
    }).onDelete('cascade'),
    idCheck: check(
      'browser_speaker_observation_sessions_id_check',
      sql`${table.id} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    targetHashCheck: check(
      'browser_speaker_observation_sessions_target_hash_check',
      sql`${table.canonicalTargetSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    meetingUrlCheck: check(
      'browser_speaker_observation_sessions_meeting_url_check',
      sql`${table.meetingUrl} ~ '^https://meet\\.google\\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$'`,
    ),
    participantCountCheck: check(
      'browser_speaker_observation_sessions_participant_count_check',
      sql`${table.lastParticipantCount} is null or ${table.lastParticipantCount} between 0 and 500`,
    ),
    timeOrderCheck: check(
      'browser_speaker_observation_sessions_time_order_check',
      sql`${table.lastObservedAt} >= ${table.startedAt}
        and (${table.endedAt} is null or ${table.endedAt} >= ${table.startedAt})
        and ${table.expiresAt} > ${table.startedAt}`,
    ),
  }),
);

export const browserSpeakerObservations = pgTable(
  'browser_speaker_observations',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    installationId: text('installation_id').notNull(),
    observationSessionId: text('observation_session_id'),
    captureSessionId: text('capture_session_id'),
    meetingId: text('meeting_id'),
    canonicalTargetSha256: text('canonical_target_sha256').notNull(),
    batchId: text('batch_id').notNull(),
    eventId: text('event_id').notNull(),
    sequence: integer('sequence').notNull(),
    eventType: text('event_type')
      .$type<'ACTIVE_SPEAKER_CHANGED' | 'PARTICIPANTS_SEEN' | 'MEETING_ENDED'>()
      .notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    speakerDisplayName: text('speaker_display_name'),
    participantNames: jsonb('participant_names').$type<string[]>(),
    participantCount: integer('participant_count'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    boundAt: timestamp('bound_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    installationEventUidx: uniqueIndex('browser_speaker_observations_installation_event_uidx').on(
      table.installationId,
      table.eventId,
    ),
    organizationUserTargetTimeIdx: index(
      'browser_speaker_observations_org_user_target_time_idx',
    ).on(table.organizationId, table.userId, table.canonicalTargetSha256, table.observedAt),
    meetingTimeIdx: index('browser_speaker_observations_meeting_time_idx').on(
      table.meetingId,
      table.observedAt,
    ),
    captureTimeIdx: index('browser_speaker_observations_capture_time_idx').on(
      table.captureSessionId,
      table.observedAt,
    ),
    observationSessionTimeIdx: index(
      'browser_speaker_observations_observation_session_time_idx',
    ).on(table.observationSessionId, table.observedAt),
    expiryIdx: index('browser_speaker_observations_expiry_idx').on(
      table.expiresAt,
      table.meetingId,
    ),
    installationTenantFk: foreignKey({
      columns: [table.installationId, table.organizationId],
      foreignColumns: [
        browserCompanionInstallations.id,
        browserCompanionInstallations.organizationId,
      ],
      name: 'browser_speaker_observations_installation_tenant_fk',
    }).onDelete('cascade'),
    captureTenantFk: foreignKey({
      columns: [table.captureSessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'browser_speaker_observations_capture_tenant_fk',
    }).onDelete('cascade'),
    observationSessionTenantFk: foreignKey({
      columns: [table.observationSessionId, table.organizationId],
      foreignColumns: [
        browserSpeakerObservationSessions.id,
        browserSpeakerObservationSessions.organizationId,
      ],
      name: 'browser_speaker_observations_observation_session_tenant_fk',
    }).onDelete('cascade'),
    meetingTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'browser_speaker_observations_meeting_tenant_fk',
    }).onDelete('cascade'),
    targetHashCheck: check(
      'browser_speaker_observations_target_hash_check',
      sql`${table.canonicalTargetSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    eventIdCheck: check(
      'browser_speaker_observations_event_id_check',
      sql`${table.eventId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    batchIdCheck: check(
      'browser_speaker_observations_batch_id_check',
      sql`${table.batchId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    sequenceCheck: check('browser_speaker_observations_sequence_check', sql`${table.sequence} > 0`),
    eventShapeCheck: check(
      'browser_speaker_observations_event_shape_check',
      sql`(
        ${table.eventType} = 'ACTIVE_SPEAKER_CHANGED'
        and ${table.participantNames} is null
        and ${table.participantCount} is null
      ) or (
        ${table.eventType} = 'PARTICIPANTS_SEEN'
        and ${table.speakerDisplayName} is null
        and ${table.participantNames} is not null
        and ${table.participantCount} between 0 and 500
      ) or (
        ${table.eventType} = 'MEETING_ENDED'
        and ${table.speakerDisplayName} is null
        and ${table.participantNames} is null
        and ${table.participantCount} is null
      )`,
    ),
    expiryCheck: check(
      'browser_speaker_observations_expiry_check',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  }),
);

export type BrowserSpeakerObservation = typeof browserSpeakerObservations.$inferSelect;
export type BrowserSpeakerObservationSession =
  typeof browserSpeakerObservationSessions.$inferSelect;
