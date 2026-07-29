import { pgTable, text, timestamp, index, jsonb } from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';

export interface HomeChatDisplayPart {
  type: 'pasted_text';
  label: string;
  text: string;
}

/**
 * Homepage AI chat sessions (last 3 retained per user).
 * Session id matches chat conversationId (conv_*).
 */
export const homeChatSessions = pgTable(
  'home_chat_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    organizationId: text('organization_id').notNull(),
    title: text('title').notNull(),
    preview: text('preview').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userUpdatedIdx: index('home_chat_sessions_user_updated_idx').on(table.userId, table.updatedAt),
  }),
);

export const homeChatMessages = pgTable(
  'home_chat_messages',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    sessionId: text('session_id')
      .notNull()
      .references(() => homeChatSessions.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    role: text('role').notNull().$type<'user' | 'assistant'>(),
    content: text('content').notNull(),
    displayParts: jsonb('display_parts').$type<HomeChatDisplayPart[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionCreatedIdx: index('home_chat_messages_session_created_idx').on(
      table.sessionId,
      table.createdAt,
    ),
    userIdIdx: index('home_chat_messages_user_id_idx').on(table.userId),
  }),
);

export const homeChatSessionsRelations = relations(homeChatSessions, ({ many }) => ({
  messages: many(homeChatMessages),
}));

export const homeChatMessagesRelations = relations(homeChatMessages, ({ one }) => ({
  session: one(homeChatSessions, {
    fields: [homeChatMessages.sessionId],
    references: [homeChatSessions.id],
  }),
}));

export type HomeChatSession = InferSelectModel<typeof homeChatSessions>;
export type HomeChatMessage = InferSelectModel<typeof homeChatMessages>;
