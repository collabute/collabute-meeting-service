import { relations, type InferSelectModel } from 'drizzle-orm';
import { integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { organization, user } from './auth';
import { createId } from './utils';

/**
 * Copied from collabute-gateway src/database/schema/agent-sandboxes.ts, which
 * owns the table and its migrations. Keep the two in sync.
 *
 * A user's cloud browser for background jobs: a boat VM whose Chrome profile
 * holds the logins they chose, saved as a named snapshot. Each job that needs
 * the web starts a short-lived copy from it. The meeting service owns the
 * lifecycle (connect, save, forget).
 */
export type AgentSandboxStatus = 'connecting' | 'ready' | 'failed';

export const agentSandboxes = pgTable(
  'agent_sandboxes',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<'boat'>().notNull().default('boat'),
    status: text('status').$type<AgentSandboxStatus>().notNull().default('connecting'),
    /** The VM open while the user signs in to sites; deleted once saved. */
    connectSandboxId: text('connect_sandbox_id'),
    /** Named snapshot jobs start from; null until the first save. */
    snapshotName: text('snapshot_name'),
    snapshotSavedAt: timestamp('snapshot_saved_at', { withTimezone: true }),
    /** Sites with saved logins, by domain, read from the profile at save time. */
    sites: jsonb('sites').$type<string[]>().notNull().default([]),
    /** Version of the VM setup script the snapshot was built with. */
    imageVersion: integer('image_version').notNull().default(1),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userIdx: uniqueIndex('agent_sandboxes_user_idx').on(table.userId),
  }),
);

export const agentSandboxesRelations = relations(agentSandboxes, ({ one }) => ({
  user: one(user, { fields: [agentSandboxes.userId], references: [user.id] }),
  organization: one(organization, {
    fields: [agentSandboxes.organizationId],
    references: [organization.id],
  }),
}));

export type AgentSandboxRecord = InferSelectModel<typeof agentSandboxes>;
