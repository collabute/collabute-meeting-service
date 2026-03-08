import { relations, type InferSelectModel } from 'drizzle-orm';
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { meetings } from './meetings';
import { users } from './auth';
import { createId } from './utils';

export const meetingInternalShares = pgTable(
  'meeting_internal_shares',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    meetingId: text('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').notNull(),
    recipientUserId: text('recipient_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sharedByUserId: text('shared_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull().$type<'direct' | 'organization'>(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByUserId: text('revoked_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('meeting_internal_shares_meeting_id_idx').on(table.meetingId),
    index('meeting_internal_shares_recipient_user_id_idx').on(
      table.recipientUserId,
    ),
    index('meeting_internal_shares_organization_id_idx').on(
      table.organizationId,
    ),
    index('meeting_internal_shares_shared_by_user_id_idx').on(
      table.sharedByUserId,
    ),
    index('meeting_internal_shares_revoked_at_idx').on(table.revokedAt),
  ],
);

export const meetingInternalSharesRelations = relations(
  meetingInternalShares,
  ({ one }) => ({
    meeting: one(meetings, {
      fields: [meetingInternalShares.meetingId],
      references: [meetings.id],
    }),
    recipient: one(users, {
      fields: [meetingInternalShares.recipientUserId],
      references: [users.id],
    }),
    sharer: one(users, {
      fields: [meetingInternalShares.sharedByUserId],
      references: [users.id],
    }),
    revokedBy: one(users, {
      fields: [meetingInternalShares.revokedByUserId],
      references: [users.id],
    }),
  }),
);

export type MeetingInternalShare = InferSelectModel<
  typeof meetingInternalShares
>;
