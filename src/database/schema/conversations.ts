import { pgTable, text, timestamp, index } from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { meetings } from './meetings';

export const meetingConversations = pgTable(
  'meeting_conversations',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    meetingId: text('meeting_id').notNull(),
    userId: text('user_id').notNull(),
    role: text('role').notNull().$type<'user' | 'assistant'>(),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('meeting_conversations_meeting_id_idx').on(table.meetingId),
    index('meeting_conversations_user_id_idx').on(table.userId),
    index('meeting_conversations_meeting_user_idx').on(
      table.meetingId,
      table.userId,
    ),
  ],
);

export const meetingConversationsRelations = relations(
  meetingConversations,
  ({ one }) => ({
    meeting: one(meetings, {
      fields: [meetingConversations.meetingId],
      references: [meetings.id],
    }),
  }),
);

export type MeetingConversation = InferSelectModel<typeof meetingConversations>;
