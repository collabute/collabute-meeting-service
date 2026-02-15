import {
  pgTable,
  text,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { meetings } from './meetings';
import { users } from './auth';

export const meetingShares = pgTable(
  'meeting_shares',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    token: text('token').notNull().unique(),
    accessMode: text('access_mode').notNull().default('public'),

    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),

    // Content snapshot — single-row read on public path, no joins
    sharedTitle: text('shared_title'),
    sharedSummary: text('shared_summary').notNull(),
    sharedParticipants: text('shared_participants'), // JSON: Array<{displayName, email}>
    sharedTopics: text('shared_topics'), // JSON: MeetingTopic[]
    sharedMeetingDate: timestamp('shared_meeting_date', {
      withTimezone: true,
    }),
    sharedDuration: text('shared_duration'),
    sharedQualityScore: text('shared_quality_score'),

    // Relations
    meetingId: text('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'set null' }),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('meeting_shares_token_idx').on(table.token),
    index('meeting_shares_meeting_id_idx').on(table.meetingId),
    index('meeting_shares_organization_id_idx').on(table.organizationId),
    index('meeting_shares_expires_at_idx').on(table.expiresAt),
  ],
);

export const meetingSharesRelations = relations(meetingShares, ({ one }) => ({
  meeting: one(meetings, {
    fields: [meetingShares.meetingId],
    references: [meetings.id],
  }),
  creator: one(users, {
    fields: [meetingShares.createdBy],
    references: [users.id],
  }),
}));

export type MeetingShare = InferSelectModel<typeof meetingShares>;
