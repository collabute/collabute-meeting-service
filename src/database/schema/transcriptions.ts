import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from './utils';
import { meetings } from './meetings';
import { meetingCaptureAttributionSourceEnum, transcriptionSourceEnum } from './enums';
import { meetingCaptureSessions } from './meeting-capture';
import { organizations } from './auth';
import {
  meetingCaptureParticipants,
  meetingCaptureTranscriptRevisions,
} from './meeting-capture-attribution';

export interface CanonicalTranscriptProvenance {
  provider?: string;
  providerAttemptId?: string;
  providerArtifactId?: string;
  providerRecordingId?: string;
  webhookEventId?: string;
  importedAt?: string;
  raw?: Record<string, unknown>;
}

export interface TranscriptWord {
  text: string;
  startTime: number;
  endTime: number;
  confidence?: number;
  speakerId?: string;
}

export const transcriptions = pgTable(
  'transcriptions',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    fullText: text('full_text').notNull(),

    language: text('language').default('en'),
    confidence: real('confidence'),
    wordCount: integer('word_count'),
    durationSeconds: real('duration_seconds'),

    modelUsed: text('model_used'),
    source: transcriptionSourceEnum('source').notNull().default('LEGACY'),
    provider: text('provider'),
    providerTranscriptId: text('provider_transcript_id'),
    captureSessionId: text('capture_session_id'),
    captureAttemptId: text('capture_attempt_id'),
    providerRecordingId: text('provider_recording_id'),
    captureTranscriptRevisionId: text('capture_transcript_revision_id'),
    captureContentSha256: text('capture_content_sha256'),
    /** This row is the single mutable current projection; revision rows own history. */
    captureRevisionLinkState: text('capture_revision_link_state').$type<'CURRENT_CANONICAL'>(),
    provenance: jsonb('provenance').$type<CanonicalTranscriptProvenance>(),
    isCanonical: boolean('is_canonical').notNull().default(true),
    ingestedAt: timestamp('ingested_at', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id').notNull(),
  },
  (table) => ({
    tenantIdentityUidx: uniqueIndex('transcriptions_id_org_uidx').on(
      table.id,
      table.organizationId,
    ),
    tenantCaptureIdentityUnique: unique('transcriptions_id_org_capture_unique').on(
      table.id,
      table.organizationId,
      table.captureSessionId,
    ),
    tenantRecordingIdentityUnique: unique(
      'transcriptions_id_org_capture_attempt_recording_unique',
    ).on(
      table.id,
      table.organizationId,
      table.captureSessionId,
      table.captureAttemptId,
      table.providerRecordingId,
    ),
    organizationMeetingUidx: uniqueIndex('transcriptions_org_meeting_uidx').on(
      table.organizationId,
      table.meetingId,
    ),
    meetingIdIdx: index('transcriptions_meeting_id_idx').on(table.meetingId),
    captureSessionIdx: index('transcriptions_capture_session_idx').on(table.captureSessionId),
    providerTranscriptUnique: uniqueIndex('transcriptions_org_provider_transcript_uidx').on(
      table.organizationId,
      table.provider,
      table.providerTranscriptId,
    ),
    captureRevisionUidx: uniqueIndex('transcriptions_capture_revision_uidx')
      .on(table.organizationId, table.captureTranscriptRevisionId)
      .where(sql`${table.captureTranscriptRevisionId} is not null`),
    meetingTenantFk: foreignKey({
      columns: [table.meetingId, table.organizationId],
      foreignColumns: [meetings.id, meetings.organizationId],
      name: 'transcriptions_meeting_tenant_fk',
    }).onDelete('restrict'),
    captureSessionTenantFk: foreignKey({
      columns: [table.captureSessionId, table.organizationId],
      foreignColumns: [meetingCaptureSessions.id, meetingCaptureSessions.organizationId],
      name: 'transcriptions_capture_session_tenant_fk',
    }).onDelete('restrict'),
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
      name: 'transcriptions_capture_revision_tenant_fk',
    }).onDelete('restrict'),
    providerPairCheck: check(
      'transcriptions_provider_pair_check',
      sql`(${table.provider} is null) = (${table.providerTranscriptId} is null)`,
    ),
    recallCanonicalCheck: check(
      'transcriptions_recall_canonical_check',
      sql`${table.source} <> 'RECALL_CANONICAL' or (${table.provider} = 'recall' and ${table.providerTranscriptId} is not null and ${table.captureSessionId} is not null and ${table.provenance} is not null and ${table.ingestedAt} is not null and ${table.isCanonical} = true)`,
    ),
    captureRevisionCheck: check(
      'transcriptions_capture_revision_check',
      sql`(${table.source} = 'RECALL_CANONICAL' and ${table.captureTranscriptRevisionId} is not null and ${table.captureContentSha256} is not null and ${table.captureContentSha256} ~ '^[0-9a-f]{64}$' and ${table.captureContentSha256} = encode(sha256(convert_to(${table.fullText}, 'UTF8')), 'hex') and ${table.captureRevisionLinkState} = 'CURRENT_CANONICAL' and ${table.captureSessionId} is not null and ${table.captureAttemptId} is not null and ${table.providerRecordingId} is not null and ${table.isCanonical} = true) or (${table.source} <> 'RECALL_CANONICAL' and ${table.captureTranscriptRevisionId} is null and ${table.captureContentSha256} is null and ${table.captureRevisionLinkState} is null and ${table.captureAttemptId} is null and ${table.providerRecordingId} is null)`,
    ),
  }),
);

export const transcriptionsRelations = relations(transcriptions, ({ one, many }) => ({
  meeting: one(meetings, {
    fields: [transcriptions.meetingId],
    references: [meetings.id],
  }),
  captureSession: one(meetingCaptureSessions, {
    fields: [transcriptions.captureSessionId],
    references: [meetingCaptureSessions.id],
  }),
  segments: many(transcriptionSegments),
}));

export const transcriptionSegments = pgTable(
  'transcription_segments',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    text: text('text').notNull(),
    startTime: real('start_time').notNull(),
    endTime: real('end_time').notNull(),
    providerStartAt: timestamp('provider_start_at', { withTimezone: true }),
    providerEndAt: timestamp('provider_end_at', { withTimezone: true }),

    speakerLabel: text('speaker_label'),
    speakerId: text('speaker_id'),
    speakerDisplayName: text('speaker_display_name'),
    providerParticipantId: text('provider_participant_id'),
    providerSegmentId: text('provider_segment_id'),
    providerRevision: integer('provider_revision'),
    sequenceNumber: integer('sequence_number'),
    words: jsonb('words').$type<TranscriptWord[]>(),
    isFinal: boolean('is_final').notNull().default(true),
    confidence: real('confidence'),

    transcriptionId: text('transcription_id').notNull(),
    organizationId: text('organization_id'),
    captureSessionId: text('capture_session_id'),
    captureAttemptId: text('capture_attempt_id'),
    providerRecordingId: text('provider_recording_id'),
    captureTranscriptRevisionId: text('capture_transcript_revision_id'),
    providerCaptureParticipantId: text('provider_capture_participant_id'),
    effectiveCaptureParticipantId: text('effective_capture_participant_id'),
    lineageKeySha256: text('lineage_key_sha256'),
    sourceOrdinal: integer('source_ordinal'),
    speakerCluster: text('speaker_cluster'),
    providerAttributionSource: meetingCaptureAttributionSourceEnum('provider_attribution_source'),
    providerAttributionConfidence: real('provider_attribution_confidence'),
    effectiveAttributionSource: meetingCaptureAttributionSourceEnum('effective_attribution_source'),
    effectiveAttributionConfidence: real('effective_attribution_confidence'),
    attributionVersion: integer('attribution_version'),
  },
  (table) => ({
    tenantSessionIdentityUnique: unique('transcription_segments_id_org_session_unique').on(
      table.id,
      table.organizationId,
      table.captureSessionId,
    ),
    tenantRecordingIdentityUnique: unique(
      'transcription_segments_id_org_session_attempt_recording_unique',
    ).on(
      table.id,
      table.organizationId,
      table.captureSessionId,
      table.captureAttemptId,
      table.providerRecordingId,
    ),
    transcriptionIdIdx: index('transcription_segments_transcription_id_idx').on(
      table.transcriptionId,
    ),
    transcriptionSequenceIdx: index('transcription_segments_transcription_sequence_idx').on(
      table.transcriptionId,
      table.sequenceNumber,
    ),
    providerSegmentUnique: uniqueIndex('transcription_segments_provider_revision_uidx').on(
      table.transcriptionId,
      table.providerSegmentId,
      table.providerRevision,
    ),
    lineageUidx: uniqueIndex('transcription_segments_revision_lineage_uidx')
      .on(table.captureTranscriptRevisionId, table.lineageKeySha256)
      .where(sql`${table.captureTranscriptRevisionId} is not null`),
    captureSessionOrderIdx: index('transcription_segments_capture_session_order_idx').on(
      table.organizationId,
      table.captureSessionId,
      table.captureTranscriptRevisionId,
      table.sourceOrdinal,
    ),
    effectiveParticipantTimeIdx: index('transcription_segments_effective_participant_time_idx').on(
      table.organizationId,
      table.captureSessionId,
      table.effectiveCaptureParticipantId,
      table.startTime,
    ),
    transcriptionCaptureTenantFk: foreignKey({
      columns: [table.transcriptionId, table.organizationId, table.captureSessionId],
      foreignColumns: [
        transcriptions.id,
        transcriptions.organizationId,
        transcriptions.captureSessionId,
      ],
      name: 'transcription_segments_transcription_capture_tenant_fk',
    }).onDelete('cascade'),
    revisionTenantFk: foreignKey({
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
      name: 'transcription_segments_revision_tenant_fk',
    }).onDelete('restrict'),
    providerParticipantTenantFk: foreignKey({
      columns: [
        table.providerCaptureParticipantId,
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
      name: 'transcription_segments_provider_participant_tenant_fk',
    }).onDelete('restrict'),
    effectiveParticipantTenantFk: foreignKey({
      columns: [
        table.effectiveCaptureParticipantId,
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
      name: 'transcription_segments_effective_participant_tenant_fk',
    }).onDelete('restrict'),
    providerRevisionPairCheck: check(
      'transcription_segments_provider_revision_pair_check',
      sql`(${table.providerSegmentId} is null) = (${table.providerRevision} is null)`,
    ),
    providerRevisionCheck: check(
      'transcription_segments_provider_revision_check',
      sql`${table.providerRevision} is null or ${table.providerRevision} >= 0`,
    ),
    finalityCheck: check(
      'transcription_segments_finality_check',
      sql`${table.isFinal} = true or ${table.providerSegmentId} is not null`,
    ),
    sequenceCheck: check(
      'transcription_segments_sequence_check',
      sql`${table.sequenceNumber} is null or ${table.sequenceNumber} >= 0`,
    ),
    timingCheck: check(
      'transcription_segments_timing_check',
      sql`${table.startTime} >= 0 and ${table.endTime} >= ${table.startTime}`,
    ),
    lineageCheck: check(
      'transcription_segments_lineage_check',
      sql`(${table.captureTranscriptRevisionId} is null and ${table.captureAttemptId} is null and ${table.providerRecordingId} is null and ${table.lineageKeySha256} is null and ${table.sourceOrdinal} is null) or (${table.captureTranscriptRevisionId} is not null and ${table.organizationId} is not null and ${table.captureSessionId} is not null and ${table.captureAttemptId} is not null and ${table.providerRecordingId} is not null and ${table.lineageKeySha256} is not null and ${table.lineageKeySha256} ~ '^[0-9a-f]{64}$' and ${table.sourceOrdinal} is not null and ${table.sourceOrdinal} >= 0)`,
    ),
    attributionTupleCheck: check(
      'transcription_segments_attribution_tuple_check',
      sql`(${table.providerCaptureParticipantId} is null and ${table.providerAttributionSource} is null and ${table.providerAttributionConfidence} is null) or (${table.providerCaptureParticipantId} is not null and ${table.providerAttributionSource} is not null and ${table.providerAttributionSource} in ('RECALL_IDENTIFICATION', 'PROVIDER_PARTICIPANT_ID', 'SPEAKER_CLUSTER', 'UNKNOWN') and ${table.providerAttributionConfidence} is not null and ${table.providerAttributionConfidence} between 0 and 1)`,
    ),
    effectiveAttributionTupleCheck: check(
      'transcription_segments_effective_attribution_tuple_check',
      sql`(${table.effectiveCaptureParticipantId} is null and ${table.effectiveAttributionSource} is null and ${table.effectiveAttributionConfidence} is null and ${table.attributionVersion} is null) or (${table.effectiveCaptureParticipantId} is not null and ${table.effectiveAttributionSource} is not null and ${table.effectiveAttributionSource} in ('RECALL_IDENTIFICATION', 'PROVIDER_PARTICIPANT_ID', 'CALENDAR_EXACT', 'USER_OVERRIDE', 'SPEAKER_CLUSTER', 'UNKNOWN') and ${table.effectiveAttributionConfidence} is not null and ${table.effectiveAttributionConfidence} between 0 and 1 and ${table.attributionVersion} is not null and ${table.attributionVersion} > 0)`,
    ),
    attributionSessionCheck: check(
      'transcription_segments_attribution_session_check',
      sql`(${table.providerCaptureParticipantId} is null and ${table.effectiveCaptureParticipantId} is null) or (${table.organizationId} is not null and ${table.captureSessionId} is not null)`,
    ),
    finalizedCaptureAttributionCheck: check(
      'transcription_segments_finalized_capture_attribution_check',
      sql`${table.captureTranscriptRevisionId} is null or (${table.isFinal} = true and ${table.providerCaptureParticipantId} is not null and ${table.effectiveCaptureParticipantId} is not null and ${table.providerAttributionSource} is not null and ${table.providerAttributionConfidence} is not null and ${table.effectiveAttributionSource} is not null and ${table.effectiveAttributionConfidence} is not null and ${table.attributionVersion} is not null)`,
    ),
    speakerClusterCheck: check(
      'transcription_segments_speaker_cluster_check',
      sql`${table.speakerCluster} is null or (length(trim(${table.speakerCluster})) between 1 and 200 and ${table.speakerCluster} !~ '[[:cntrl:]]')`,
    ),
  }),
);

export const transcriptionSegmentsRelations = relations(transcriptionSegments, ({ one }) => ({
  transcription: one(transcriptions, {
    fields: [transcriptionSegments.transcriptionId],
    references: [transcriptions.id],
  }),
}));

/** Append-only effective-attribution corrections; provider attribution is immutable. */
export const transcriptionSegmentAttributionCorrections = pgTable(
  'transcription_segment_attribution_corrections',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id').notNull(),
    captureSessionId: text('capture_session_id').notNull(),
    captureAttemptId: text('capture_attempt_id').notNull(),
    providerRecordingId: text('provider_recording_id').notNull(),
    segmentId: text('segment_id').notNull(),
    actorUserIdSnapshot: text('actor_user_id_snapshot').notNull(),
    actorMembershipIdSnapshot: text('actor_membership_id_snapshot').notNull(),
    expectedVersion: integer('expected_version').notNull(),
    resultingVersion: integer('resulting_version').notNull(),
    beforeParticipantId: text('before_participant_id'),
    afterParticipantId: text('after_participant_id').notNull(),
    beforeSource: meetingCaptureAttributionSourceEnum('before_source'),
    afterSource: meetingCaptureAttributionSourceEnum('after_source').notNull(),
    beforeConfidence: real('before_confidence'),
    afterConfidence: real('after_confidence').notNull(),
    reason: text('reason').notNull(),
    correctedAt: timestamp('corrected_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    segmentVersionUidx: uniqueIndex('segment_attribution_corrections_version_uidx').on(
      table.segmentId,
      table.resultingVersion,
    ),
    sessionOrderIdx: index('segment_attribution_corrections_session_order_idx').on(
      table.organizationId,
      table.captureSessionId,
      table.correctedAt,
      table.id,
    ),
    afterParticipantTenantFk: foreignKey({
      columns: [
        table.afterParticipantId,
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
      name: 'segment_attribution_corrections_after_participant_tenant_fk',
    }).onDelete('restrict'),
    beforeParticipantTenantFk: foreignKey({
      columns: [
        table.beforeParticipantId,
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
      name: 'segment_attribution_corrections_before_participant_tenant_fk',
    }).onDelete('restrict'),
    segmentTenantFk: foreignKey({
      columns: [
        table.segmentId,
        table.organizationId,
        table.captureSessionId,
        table.captureAttemptId,
        table.providerRecordingId,
      ],
      foreignColumns: [
        transcriptionSegments.id,
        transcriptionSegments.organizationId,
        transcriptionSegments.captureSessionId,
        transcriptionSegments.captureAttemptId,
        transcriptionSegments.providerRecordingId,
      ],
      name: 'segment_attribution_corrections_segment_tenant_fk',
    }).onDelete('restrict'),
    versionCheck: check(
      'segment_attribution_corrections_version_check',
      sql`${table.expectedVersion} > 0 and ${table.resultingVersion} = ${table.expectedVersion} + 1`,
    ),
    attributionCheck: check(
      'segment_attribution_corrections_attribution_check',
      sql`${table.afterSource} in ('CALENDAR_EXACT', 'USER_OVERRIDE', 'UNKNOWN') and ${table.afterConfidence} between 0 and 1 and ((${table.beforeParticipantId} is null and ${table.beforeSource} is null and ${table.beforeConfidence} is null) or (${table.beforeParticipantId} is not null and ${table.beforeSource} is not null and ${table.beforeConfidence} is not null and ${table.beforeConfidence} between 0 and 1))`,
    ),
    actorReasonCheck: check(
      'segment_attribution_corrections_actor_reason_check',
      sql`length(trim(${table.actorUserIdSnapshot})) between 1 and 200 and length(trim(${table.actorMembershipIdSnapshot})) between 1 and 200 and length(trim(${table.reason})) between 3 and 500 and ${table.reason} !~ '[[:cntrl:]]'`,
    ),
  }),
);
