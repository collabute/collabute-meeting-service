import {
  pgTable,
  text,
  timestamp,
  index,
  customType,
  jsonb,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createId } from './utils';
import { transcriptions } from './transcriptions';

type MeetingTopic = {
  id: string;
  name: string;
  description: string;
};

// Custom type for pgvector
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

export const meetingSummaries = pgTable(
  'meeting_summaries',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    summary: text('summary').notNull(),
    cleanedText: text('cleaned_text').notNull(),
    embedding: vector('embedding'),

    aiModel: text('ai_model').notNull(),
    embeddingModel: text('embedding_model'),
    topics: jsonb('topics').$type<MeetingTopic[]>(),

    processedAt: timestamp('processed_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    transcriptionId: text('transcription_id').notNull().unique(),
  },
  (table) => ({
    transcriptionIdIdx: index('meeting_summaries_transcription_id_idx').on(
      table.transcriptionId,
    ),
  }),
);

export const meetingSummariesRelations = relations(
  meetingSummaries,
  ({ one }) => ({
    transcription: one(transcriptions, {
      fields: [meetingSummaries.transcriptionId],
      references: [transcriptions.id],
    }),
  }),
);
