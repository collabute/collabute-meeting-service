import { pgTable, text, timestamp, index, integer } from 'drizzle-orm/pg-core';
import { type InferSelectModel } from 'drizzle-orm';

export const CHAT_ARTIFACT_KINDS = ['html', 'pdf', 'docx', 'image'] as const;
export type ChatArtifactKind = (typeof CHAT_ARTIFACT_KINDS)[number];
export type ChatArtifactStatus = 'ready' | 'error';

/**
 * Files the chat agent creates (HTML pages, PDFs, Word docs, images).
 * No FK to home chat sessions: artifacts outlive the 3-session chat retention.
 * Revisions are new rows pointing at the first version via parent_id.
 */
export const chatArtifacts = pgTable(
  'chat_artifacts',
  {
    /** `art_` + cuid2 */
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    /** Owner; only the owner can read it in Phase 1. */
    userId: text('user_id').notNull(),
    conversationId: text('conversation_id'),
    toolCallId: text('tool_call_id'),
    /** First version's id; null on v1. */
    parentId: text('parent_id'),
    version: integer('version').notNull().default(1),
    kind: text('kind').notNull().$type<ChatArtifactKind>(),
    title: text('title').notNull(),
    /** Mime of the deliverable. */
    mimeType: text('mime_type').notNull(),
    /** S3 key of the deliverable; null for a PDF awaiting client render. */
    fileKey: text('file_key'),
    /** S3 key of the HTML/Markdown source; null for images. */
    sourceKey: text('source_key'),
    sizeBytes: integer('size_bytes'),
    status: text('status').notNull().$type<ChatArtifactStatus>(),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userCreatedIdx: index('chat_artifacts_user_created_idx').on(table.userId, table.createdAt),
    conversationIdx: index('chat_artifacts_conversation_id_idx').on(table.conversationId),
    parentIdx: index('chat_artifacts_parent_id_idx').on(table.parentId),
  }),
);

export type ChatArtifact = InferSelectModel<typeof chatArtifacts>;
