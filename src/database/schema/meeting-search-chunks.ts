import {
  check,
  customType,
  foreignKey,
  index,
  jsonb,
  real,
  text,
  timestamp,
  pgTable,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from './utils';
import { meetings } from './meetings';
import { transcriptions } from './transcriptions';
import {
  meetingCaptureParticipants,
  meetingCaptureTranscriptRevisions,
} from './meeting-capture-attribution';

const vector = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return 'vector(1536)';
  },
  toDriver(value: number[]): string {
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string): number[] {
    return JSON.parse(value);
  },
});

export const meetingSearchChunkSources = ['title', 'summary', 'topic', 'transcript'] as const;
export type MeetingSearchChunkSource = (typeof meetingSearchChunkSources)[number];

export const meetingSearchChunks = pgTable(
  'meeting_search_chunks',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    meetingId: text('meeting_id').notNull(),
    organizationId: text('organization_id').notNull(),
    transcriptionId: text('transcription_id'),
    captureSessionId: text('capture_session_id'),
    captureAttemptId: text('capture_attempt_id'),
    providerRecordingId: text('provider_recording_id'),
    captureTranscriptRevisionId: text('capture_transcript_revision_id'),
    captureRevisionLinkState: text('capture_revision_link_state').$type<
      'CURRENT_CANONICAL' | 'HISTORICAL'
    >(),
    captureParticipantId: text('capture_participant_id'),
    source: text('source').notNull().$type<MeetingSearchChunkSource>(),
    text: text('text').notNull(),
    embedding: vector('embedding'),
    embeddingModel: text('embedding_model'),
    startTime: real('start_time'),
    endTime: real('end_time'),
    speakerLabel: text('speaker_label'),
    primarySegmentId: text('primary_segment_id'),
    segmentIds: jsonb('segment_ids').$type<string[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    organizationIdIdx: index('meeting_search_chunks_organization_id_idx').on(table.organizationId),
    meetingIdIdx: index('meeting_search_chunks_meeting_id_idx').on(table.meetingId),
    sourceIdx: index('meeting_search_chunks_source_idx').on(table.source),
    captureRevisionIdx: index('meeting_search_chunks_capture_revision_idx').on(
      table.organizationId,
      table.captureSessionId,
      table.captureAttemptId,
      table.providerRecordingId,
      table.captureTranscriptRevisionId,
    ),
    captureParticipantIdx: index('meeting_search_chunks_capture_participant_idx').on(
      table.organizationId,
      table.captureSessionId,
      table.captureAttemptId,
      table.providerRecordingId,
      table.captureParticipantId,
    ),
    captureRevisionTenantFk: foreignKey({
      columns: [
        table.captureTranscriptRevisionId,
        table.organizationId,
        table.captureSessionId,
        table.captureAttemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureTranscriptRevisions.id,
        meetingCaptureTranscriptRevisions.organizationId,
        meetingCaptureTranscriptRevisions.sessionId,
        meetingCaptureTranscriptRevisions.attemptId,
        meetingCaptureTranscriptRevisions.providerRecordingId,
      ],
      name: 'meeting_search_chunks_capture_revision_tenant_fk',
    }).onDelete('restrict'),
    captureParticipantTenantFk: foreignKey({
      columns: [
        table.captureParticipantId,
        table.organizationId,
        table.captureSessionId,
        table.captureAttemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        meetingCaptureParticipants.id,
        meetingCaptureParticipants.organizationId,
        meetingCaptureParticipants.sessionId,
        meetingCaptureParticipants.attemptId,
        meetingCaptureParticipants.providerRecordingId,
      ],
      name: 'meeting_search_chunks_capture_participant_tenant_fk',
    }).onDelete('restrict'),
    canonicalCaptureLineageCheck: check(
      'meeting_search_chunks_canonical_capture_lineage_check',
      sql`(${table.captureTranscriptRevisionId} is null and ${table.captureRevisionLinkState} is null and ${table.captureAttemptId} is null and ${table.providerRecordingId} is null and ${table.captureParticipantId} is null) or (${table.captureTranscriptRevisionId} is not null and ${table.captureRevisionLinkState} in ('CURRENT_CANONICAL', 'HISTORICAL') and ${table.captureSessionId} is not null and ${table.captureAttemptId} is not null and ${table.providerRecordingId} is not null)`,
    ),
  }),
);

export const meetingSearchChunksRelations = relations(meetingSearchChunks, ({ one }) => ({
  meeting: one(meetings, {
    fields: [meetingSearchChunks.meetingId],
    references: [meetings.id],
  }),
  transcription: one(transcriptions, {
    fields: [meetingSearchChunks.transcriptionId],
    references: [transcriptions.id],
  }),
}));
