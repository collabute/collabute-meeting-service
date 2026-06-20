import { pgTable, text, timestamp, index, real, unique } from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { meetingSourceEnum, meetingStatusEnum, meetingModeEnum } from './enums';
import { organizations, users } from './auth';
import { audioChunks } from './audio';
import { transcriptions } from './transcriptions';

export const meetings = pgTable(
  'meetings',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    title: text('title'),
    source: meetingSourceEnum('source').notNull().default('MANUAL'),
    externalId: text('external_id'),
    meetingUrl: text('meeting_url'),

    status: meetingStatusEnum('status').notNull().default('SCHEDULED'),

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

    // Meeting quality signals (populated by post-meeting analysis)
    qualityScore: text('quality_score'), // 'productive' | 'moderate' | 'needs-attention'
    qualitySignals: text('quality_signals'), // JSON array of quality signals

    // Capture mode — STANDARD (system + mic), MEETING_ROOM (mic only, Nova streaming diarization)
    mode: meetingModeEnum('mode').notNull().default('STANDARD'),

    // Cached public share token — points to the meeting's active public meeting_shares
    // row so the shareable link travels with meeting data (instant copy, no round-trip).
    shareToken: text('share_token'),
  },
  (table) => [
    index('meetings_organization_id_idx').on(table.organizationId),
    index('meetings_external_id_idx').on(table.externalId),
    index('meetings_status_idx').on(table.status),
  ],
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

    meetingId: text('meeting_id').notNull(),
  },
  (table) => [
    index('meeting_participants_meeting_id_idx').on(table.meetingId),
    unique('meeting_participants_meeting_email_unique').on(table.meetingId, table.email),
  ],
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

export type Meeting = InferSelectModel<typeof meetings>;
export type MeetingParticipant = InferSelectModel<typeof meetingParticipants>;
