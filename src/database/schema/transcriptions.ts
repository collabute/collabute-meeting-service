import { pgTable, text, timestamp, index, integer, real } from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { meetings } from './meetings';
import { organizations } from './auth';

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
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id').notNull().unique(),
  },
  (table) => [index('transcriptions_meeting_id_idx').on(table.meetingId)],
);

export const transcriptionsRelations = relations(transcriptions, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [transcriptions.organizationId],
    references: [organizations.id],
  }),
  meeting: one(meetings, {
    fields: [transcriptions.meetingId],
    references: [meetings.id],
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

    speakerLabel: text('speaker_label'),
    speakerId: text('speaker_id'),
    confidence: real('confidence'),

    transcriptionId: text('transcription_id').notNull(),
  },
  (table) => [index('transcription_segments_transcription_id_idx').on(table.transcriptionId)],
);

export const transcriptionSegmentsRelations = relations(transcriptionSegments, ({ one }) => ({
  transcription: one(transcriptions, {
    fields: [transcriptionSegments.transcriptionId],
    references: [transcriptions.id],
  }),
}));

export type Transcription = InferSelectModel<typeof transcriptions>;
export type TranscriptionSegment = InferSelectModel<typeof transcriptionSegments>;
