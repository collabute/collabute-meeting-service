import { type InferSelectModel } from 'drizzle-orm';
import { boolean, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { organization } from './auth';
import { createId } from './utils';

// Canonical schema is owned and migrated by collabute-gateway.
export const organizationSettings = pgTable('organization_settings', {
  id: text('id').primaryKey().$defaultFn(createId),
  organizationId: text('organization_id')
    .notNull()
    .unique()
    .references(() => organization.id, { onDelete: 'cascade' }),
  displayName: text('display_name'),
  timezone: text('timezone').default('UTC'),
  allowMemberInvites: boolean('allow_member_invites').default(false).notNull(),
  requireAdminApproval: boolean('require_admin_approval').default(true).notNull(),
  meetingAutoShareMode: text('meeting_auto_share_mode')
    .$type<'off' | 'organization' | 'selected'>()
    .default('off')
    .notNull(),
  meetingAutoShareUserIds: jsonb('meeting_auto_share_user_ids')
    .$type<string[]>()
    .default([])
    .notNull(),
  defaultTaskDestination: text('default_task_destination')
    .$type<'COLLABUTE' | 'LINEAR' | 'JIRA'>()
    .default('COLLABUTE')
    .notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export type OrganizationSettings = InferSelectModel<typeof organizationSettings>;
