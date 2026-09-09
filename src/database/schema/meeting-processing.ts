import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { organizations } from './auth';
import {
  meetingProcessingOutboxStatusEnum,
  meetingProcessingReasonEnum,
} from './enums';
import { meetingCaptureTranscriptRevisions } from './meeting-capture-attribution';
import { meetingCaptureSessions } from './meeting-capture';
import { meetings } from './meetings';
import { createId } from './utils';

/** Durable meeting-processing outbox consumed by meeting-service workers. */
export const meetingProcessingOutbox = pgTable(
  'meeting_processing_outbox',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id').notNull(),
    processingGeneration: integer('processing_generation').notNull(),
    reason: meetingProcessingReasonEnum('reason').notNull(),
    captureSessionId: text('capture_session_id'),
    transcriptRevisionId: text('transcript_revision_id'),
    status: meetingProcessingOutboxStatusEnum('status').notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(10),
    leaseGeneration: integer('lease_generation').notNull().default(0),
    leaseTokenSha256: text('lease_token_sha256'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    generationUidx: uniqueIndex('meeting_processing_outbox_generation_uidx').on(
      table.organizationId,
      table.meetingId,
      table.processingGeneration,
    ),
    revisionUidx: uniqueIndex('meeting_processing_outbox_revision_uidx')
      .on(table.organizationId, table.transcriptRevisionId)
      .where(sql`${table.transcriptRevisionId} is not null`),
    readyIdx: index('meeting_processing_outbox_ready_idx')
      .on(table.status, table.nextRunAt)
      .where(sql`${table.status} = 'PENDING'`),
    leaseIdx: index('meeting_processing_outbox_lease_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.status} = 'LEASED'`),
    meetingTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'meeting_processing_outbox_meeting_tenant_fk',
    }).onDelete('cascade'),
    sessionTenantFk: foreignKey({
      columns: [table.captureSessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'meeting_processing_outbox_session_tenant_fk',
    }).onDelete('cascade'),
    revisionTenantFk: foreignKey({
      columns: [
        table.transcriptRevisionId,
        table.organizationId,
        table.captureSessionId,
      ],
      foreignColumns: [
        meetingCaptureTranscriptRevisions.id,
        meetingCaptureTranscriptRevisions.organizationId,
        meetingCaptureTranscriptRevisions.sessionId,
      ],
      name: 'meeting_processing_outbox_revision_tenant_fk',
    }).onDelete('cascade'),
    processingGenerationCheck: check(
      'meeting_processing_outbox_generation_check',
      sql`${table.processingGeneration} > 0`,
    ),
    reasonLineageCheck: check(
      'meeting_processing_outbox_reason_lineage_check',
      sql`(${table.reason} = 'TRANSCRIPT_REINDEX' and ${table.captureSessionId} is not null and ${table.transcriptRevisionId} is not null) or (${table.reason} in ('MEETING_ENDED', 'RECOVERY') and ${table.captureSessionId} is null and ${table.transcriptRevisionId} is null)`,
    ),
    stateCheck: check(
      'meeting_processing_outbox_state_check',
      sql`(${table.status} = 'PENDING' and ${table.attemptCount} < ${table.maxAttempts} and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is not null and ${table.completedAt} is null and ${table.deadLetteredAt} is null and (${table.lastErrorCode} is null or ${table.lastErrorCode} = 'PROCESSING_FAILED')) or (${table.status} = 'LEASED' and ${table.leaseGeneration} > 0 and ${table.attemptCount} between 1 and ${table.maxAttempts} and ${table.leaseTokenSha256} is not null and ${table.leaseTokenSha256} ~ '^[0-9a-f]{64}$' and ${table.leaseExpiresAt} is not null and ${table.leaseExpiresAt} > ${table.updatedAt} and ${table.nextRunAt} is null and ${table.completedAt} is null and ${table.deadLetteredAt} is null and ${table.lastErrorCode} is null) or (${table.status} = 'COMPLETED' and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is null and ${table.completedAt} is not null and ${table.deadLetteredAt} is null and ${table.lastErrorCode} is null) or (${table.status} = 'DEAD_LETTER' and ${table.leaseTokenSha256} is null and ${table.leaseExpiresAt} is null and ${table.nextRunAt} is null and ${table.completedAt} is null and ${table.deadLetteredAt} is not null and ${table.lastErrorCode} is not null and ${table.lastErrorCode} in ('PROCESSING_FAILED', 'LEASE_EXHAUSTED'))`,
    ),
  }),
);

export type MeetingProcessingOutbox = typeof meetingProcessingOutbox.$inferSelect;
