import {
  pgTable,
  text,
  timestamp,
  index,
  integer,
  real,
  unique,
} from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { audioChunkStatusEnum } from './enums';
import { meetings } from './meetings';

export const audioChunks = pgTable(
  'audio_chunks',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    sequenceNumber: integer('sequence_number').notNull(),
    startTime: real('start_time').notNull(),
    endTime: real('end_time').notNull(),
    duration: real('duration').notNull(),

    storageUrl: text('storage_url').notNull(),
    mimeType: text('mime_type').notNull().default('audio/webm'),
    sizeBytes: integer('size_bytes').notNull(),

    status: audioChunkStatusEnum('status').notNull().default('RECEIVED'),
    processedAt: timestamp('processed_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),

    meetingId: text('meeting_id').notNull(),
  },
  (table) => [
    index('audio_chunks_meeting_id_idx').on(table.meetingId),
    index('audio_chunks_status_idx').on(table.status),
    unique('audio_chunks_meeting_sequence_unique').on(
      table.meetingId,
      table.sequenceNumber,
    ),
  ],
);

export const audioChunksRelations = relations(audioChunks, ({ one }) => ({
  meeting: one(meetings, {
    fields: [audioChunks.meetingId],
    references: [meetings.id],
  }),
}));

export type AudioChunk = InferSelectModel<typeof audioChunks>;
