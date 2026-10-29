import { pgTable, text, timestamp, index, jsonb } from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';

export interface HomeChatPastedTextDisplayPart {
  type: 'pasted_text';
  label: string;
  text: string;
}

/**
 * Confirmation cards the chat persists in `display_parts` so they survive a
 * reload. Copied from the gateway; a type missing here is dropped on sync.
 */
export const HOME_CHAT_CONFIRMATION_ARTIFACT_TYPES = [
  'task_preview',
  'bulk_task_preview',
  'calendar_event_preview',
  'schedule_preview',
  'email_preview',
  'notion_page_preview',
  // Write previews for per-user remote MCP connectors (e.g. Linear).
  'connector_action_preview',
  'company_brain_preview',
  'booking_action_preview',
] as const;

export const HOME_CHAT_CONFIRMATION_ACTIONS = [
  'ingest',
  'correct',
  'remove',
  'create',
  'update',
  'assign',
  'append',
  'update_properties',
  'delete',
  'cancel',
  'book_meeting',
  'create_scheduling_link',
  'reschedule',
] as const;

export interface HomeChatAssistantConfirmationDisplayPart {
  type: 'assistant_confirmation';
  pendingId: string;
  artifactType: (typeof HOME_CHAT_CONFIRMATION_ARTIFACT_TYPES)[number];
  toolName: string;
  preview: {
    action?: (typeof HOME_CHAT_CONFIRMATION_ACTIONS)[number];
    title?: string;
    description?: string;
    providerType?: string;
    destructive?: boolean;
    requiresConfirmation?: boolean;
  };
  confirmationState: 'pending';
}

export interface HomeChatAssistantConfirmationReceiptDisplayPart {
  type: 'assistant_confirmation_receipt';
  pendingId: string;
  state: 'succeeded' | 'failed' | 'cancelled' | 'in_progress';
  retryable: boolean;
}

export interface HomeChatFollowUpSuggestionsDisplayPart {
  type: 'follow_up_suggestions';
  suggestions: string[];
}

/** A file the agent created with createArtifact; content is fetched on demand. */
export interface HomeChatGeneratedArtifactDisplayPart {
  type: 'generated_artifact';
  artifactId: string;
  kind: 'html' | 'pdf' | 'docx' | 'image';
  title: string;
  version: number;
  mimeType: string;
}

/** A saved document the user attached to their message from Documents. */
export interface HomeChatAttachedDocumentDisplayPart {
  type: 'attached_document';
  documentId: string;
  name: string;
}

export type HomeChatDisplayPart =
  | HomeChatPastedTextDisplayPart
  | HomeChatAttachedDocumentDisplayPart
  | HomeChatAssistantConfirmationDisplayPart
  | HomeChatAssistantConfirmationReceiptDisplayPart
  | HomeChatFollowUpSuggestionsDisplayPart
  | HomeChatGeneratedArtifactDisplayPart;

/**
 * Homepage AI chat sessions (last 50 retained per user).
 * Session id matches chat conversationId (conv_*).
 */
export const homeChatSessions = pgTable(
  'home_chat_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    organizationId: text('organization_id').notNull(),
    title: text('title').notNull(),
    preview: text('preview').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userUpdatedIdx: index('home_chat_sessions_user_updated_idx').on(table.userId, table.updatedAt),
  }),
);

export const homeChatMessages = pgTable(
  'home_chat_messages',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    sessionId: text('session_id')
      .notNull()
      .references(() => homeChatSessions.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    role: text('role').notNull().$type<'user' | 'assistant'>(),
    content: text('content').notNull(),
    displayParts: jsonb('display_parts').$type<HomeChatDisplayPart[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionCreatedIdx: index('home_chat_messages_session_created_idx').on(
      table.sessionId,
      table.createdAt,
    ),
    userIdIdx: index('home_chat_messages_user_id_idx').on(table.userId),
  }),
);

export const homeChatSessionsRelations = relations(homeChatSessions, ({ many }) => ({
  messages: many(homeChatMessages),
}));

export const homeChatMessagesRelations = relations(homeChatMessages, ({ one }) => ({
  session: one(homeChatSessions, {
    fields: [homeChatMessages.sessionId],
    references: [homeChatSessions.id],
  }),
}));

export type HomeChatSession = InferSelectModel<typeof homeChatSessions>;
export type HomeChatMessage = InferSelectModel<typeof homeChatMessages>;
