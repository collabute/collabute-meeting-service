import { relations, type InferSelectModel } from 'drizzle-orm';
import { index, jsonb, pgTable, real, text, timestamp } from 'drizzle-orm/pg-core';
import { organization, user } from './auth';
import { createId } from './utils';

/**
 * Copied from collabute-gateway src/database/schema/agent-jobs.ts, which
 * owns the table and its migrations. Keep the two in sync.
 *
 * Background jobs the voice agent runs for a user ("go through my unread
 * email and draft replies"). The meeting service owns the lifecycle: it
 * creates the row, runs it as an Inngest workflow, and pushes every change
 * to the desktop as `agent-job:updated`.
 */
export type AgentJobStatus = 'queued' | 'running' | 'needs_you' | 'done' | 'failed' | 'cancelled';

/** Where the work happens. Only `connector` (the chat agent's own tools) exists so far. */
export type AgentJobExecutor = 'connector' | 'local_browser' | 'boat' | 'mac_app';

export interface AgentJobStep {
  label: string;
  status: 'started' | 'complete' | 'error';
  /** Tool or step key, for receipts. */
  key?: string;
  at: string;
}

/** A prepared action the job is waiting on the user to approve. */
export interface AgentJobApproval {
  pendingId: string;
  kind: string;
  /** What to ask, e.g. "Send the reply to Ali?" */
  question: string;
}

export interface AgentJobUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  vmSeconds?: number;
}

export const agentJobs = pgTable(
  'agent_jobs',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    /** The chat the job was started from. */
    sourceConversationId: text('source_conversation_id'),
    /** The job's own chat session: its full transcript, opened as the receipt. */
    conversationId: text('conversation_id').notNull(),
    title: text('title').notNull(),
    /** What the agent was asked to do, in its own words. */
    instructions: text('instructions').notNull(),
    status: text('status').$type<AgentJobStatus>().notNull().default('queued'),
    executor: text('executor').$type<AgentJobExecutor>().notNull().default('connector'),
    /** One short line: the current step, the question, or the result. */
    detail: text('detail'),
    progress: real('progress'),
    steps: jsonb('steps').$type<AgentJobStep[]>().notNull().default([]),
    approval: jsonb('approval').$type<AgentJobApproval | null>(),
    result: jsonb('result').$type<{ text: string } | null>(),
    /** What Sarah says when it finishes. */
    spokenSummary: text('spoken_summary'),
    error: text('error'),
    usage: jsonb('usage').$type<AgentJobUsage>().notNull().default({}),
    sandboxId: text('sandbox_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => ({
    userRecentIdx: index('agent_jobs_user_recent_idx').on(table.userId, table.createdAt),
    userStatusIdx: index('agent_jobs_user_status_idx').on(table.userId, table.status),
  }),
);

export const agentJobsRelations = relations(agentJobs, ({ one }) => ({
  user: one(user, { fields: [agentJobs.userId], references: [user.id] }),
  organization: one(organization, {
    fields: [agentJobs.organizationId],
    references: [organization.id],
  }),
}));

export type AgentJobRecord = InferSelectModel<typeof agentJobs>;
