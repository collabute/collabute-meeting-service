import {
  customType,
  index,
  jsonb,
  real,
  text,
  timestamp,
  pgTable,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createId } from './utils';
import { meetings } from './meetings';
import { transcriptions } from './transcriptions';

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
  (table) => [ 
    index('meeting_search_chunks_organization_id_idx').on(table.organizationId),
    index('meeting_search_chunks_meeting_id_idx').on(table.meetingId),
    index('meeting_search_chunks_source_idx').on(table.source),
  ],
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
