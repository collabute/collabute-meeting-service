import {
  pgTable,
  text,
  timestamp,
  index,
  real,
  unique,
  uniqueIndex,
  jsonb,
  foreignKey,
  integer,
  check,
} from 'drizzle-orm/pg-core';
import { relations, sql, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import {
  meetingSourceEnum,
  meetingStatusEnum,
  meetingQualityScoreEnum,
  meetingModeEnum,
} from './enums';
import { organizations, users } from './auth';
import { meetingCaptureOccurrences } from './capture-mode';

export interface QualitySignal {
  type: string;
  label: string;
  score: number;
}

export const meetings = pgTable(
  'meetings',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    title: text('title'),
    source: meetingSourceEnum('source').notNull().default('MANUAL'),
    externalId: text('external_id'),
    meetingUrl: text('meeting_url'),

    status: meetingStatusEnum('status').notNull().default('SCHEDULED'),
    activeProcessingGeneration: integer('active_processing_generation').notNull().default(0),

    // Timing
    scheduledStart: timestamp('scheduled_start', { withTimezone: true }),
    scheduledEnd: timestamp('scheduled_end', { withTimezone: true }),
    actualStart: timestamp('actual_start', { withTimezone: true }),
    actualEnd: timestamp('actual_end', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    // Additive/shadow-ready: legacy local meetings remain null until the
    // ownership-enforcement rollout reaches their organization.
    captureOccurrenceId: text('capture_occurrence_id'),

    // Meeting quality signals (populated by post-meeting analysis)
    qualityScore: meetingQualityScoreEnum('quality_score'),
    qualitySignals: jsonb('quality_signals').$type<QualitySignal[]>(),

    // Capture mode — STANDARD (system + mic), MEETING_ROOM (mic only, no speaker labels)
    mode: meetingModeEnum('mode').notNull().default('STANDARD'),

    // Cached public share token — points to the meeting's active public meeting_shares
    // row so the shareable link travels with meeting data (instant copy, no round-trip).
    shareToken: text('share_token'),
  },
  (table) => ({
    tenantIdentityUidx: uniqueIndex('meetings_id_org_uidx').on(table.id, table.organizationId),
    captureOccurrenceTenantIdentityUnique: unique('meetings_id_org_capture_occurrence_unique').on(
      table.id,
      table.organizationId,
      table.captureOccurrenceId,
    ),
    captureOccurrenceUidx: uniqueIndex('meetings_org_capture_occurrence_uidx')
      .on(table.organizationId, table.captureOccurrenceId)
      .where(sql`${table.captureOccurrenceId} is not null`),
    organizationIdIdx: index('meetings_organization_id_idx').on(table.organizationId),
    externalIdIdx: index('meetings_external_id_idx').on(table.externalId),
    statusIdx: index('meetings_status_idx').on(table.status),
    organizationExternalIdUnique: unique('meetings_organization_external_id_unique').on(
      table.organizationId,
      table.externalId,
    ),
    captureOccurrenceTenantFk: foreignKey({
      columns: [table.captureOccurrenceId, table.organizationId],
      foreignColumns: [meetingCaptureOccurrences.id, meetingCaptureOccurrences.organizationId],
      name: 'meetings_capture_occurrence_tenant_fk',
    }).onDelete('restrict'),
    activeProcessingGenerationCheck: check(
      'meetings_active_processing_generation_check',
      sql`${table.activeProcessingGeneration} >= 0`,
    ),
  }),
);

export const meetingsRelations = relations(meetings, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [meetings.organizationId],
    references: [organizations.id],
  }),
  participants: many(meetingParticipants),
  audioChunks: many(audioChunks),
  transcription: one(transcriptions),
}));

export const meetingParticipants = pgTable(
  'meeting_participants',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    displayName: text('display_name').notNull(),
    email: text('email'),

    // Match status
    matchedUserId: text('matched_user_id'),
    matchConfidence: real('match_confidence'),

    // Timestamps
    joinedAt: timestamp('joined_at', { withTimezone: true }),
    leftAt: timestamp('left_at', { withTimezone: true }),
    browserObservedAt: timestamp('browser_observed_at', { withTimezone: true }),
    browserNormalizedNameSha256: text('browser_normalized_name_sha256'),
    browserObservationId: text('browser_observation_id'),

    meetingId: text('meeting_id').notNull(),
  },
  (table) => ({
    meetingIdIdx: index('meeting_participants_meeting_id_idx').on(table.meetingId),
    meetingEmailUnique: unique('meeting_participants_meeting_email_unique').on(
      table.meetingId,
      table.email,
    ),
    browserNameUidx: uniqueIndex('meeting_participants_browser_name_uidx')
      .on(table.meetingId, table.browserNormalizedNameSha256)
      .where(sql`${table.browserNormalizedNameSha256} is not null`),
  }),
);

export const meetingParticipantsRelations = relations(meetingParticipants, ({ one }) => ({
  meeting: one(meetings, {
    fields: [meetingParticipants.meetingId],
    references: [meetings.id],
  }),
  user: one(users, {
    fields: [meetingParticipants.matchedUserId],
    references: [users.id],
  }),
}));

import { audioChunks } from './audio';
import { transcriptions } from './transcriptions';

/** Meeting-service compatibility exports; gateway omits these aliases. */
export type Meeting = InferSelectModel<typeof meetings>;
export type MeetingParticipant = InferSelectModel<typeof meetingParticipants>;
