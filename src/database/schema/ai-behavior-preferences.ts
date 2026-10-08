import { pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { user } from './auth';
import { createId } from './utils';

/**
 * Copy of the gateway's ai_behavior_preferences table (gateway owns its
 * migrations). Meeting-service only reads focusDomains to decide whether
 * meeting prep is on.
 */
export const aiBehaviorPreferences = pgTable(
  'ai_behavior_preferences',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => createId()),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    proactivityLevel: text('proactivity_level').default('suggest').notNull(),
    responseStyle: text('response_style').default('concise').notNull(),
    focusDomains: text('focus_domains').array().notNull().default([]),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => ({
    userIdUidx: uniqueIndex('ai_behavior_preferences_user_id_uidx').on(table.userId),
  }),
);
