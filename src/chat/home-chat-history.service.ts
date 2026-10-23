import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray, max, min } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  HOME_CHAT_CONFIRMATION_ACTIONS,
  HOME_CHAT_CONFIRMATION_ARTIFACT_TYPES,
  homeChatMessages,
  homeChatSessions,
  type HomeChatDisplayPart,
  type HomeChatGeneratedArtifactDisplayPart,
} from '../database/schema/home-chat';
import { meetingConversations } from '../database/schema/conversations';
import { meetings } from '../database/schema/meetings';
import { CHAT_ARTIFACT_KINDS, chatArtifacts } from '../database/schema/chat-artifacts';

const MAX_SESSIONS_PER_USER = 50;
const MAX_MEETING_CHATS = 50;
const MAX_TITLE_LENGTH = 60;
const MAX_PREVIEW_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 4000;
// Room for several generated files plus follow-up suggestions on one reply.
const MAX_DISPLAY_PARTS = 8;
const MAX_DISPLAY_LABEL_LENGTH = 160;
const MAX_DISPLAY_TEXT_LENGTH = 100_000;
const MAX_CONFIRMATION_PENDING_ID_LENGTH = 128;
const MAX_CONFIRMATION_TOOL_NAME_LENGTH = 100;
const MAX_CONFIRMATION_TITLE_LENGTH = 300;
const MAX_CONFIRMATION_DESCRIPTION_LENGTH = 2_000;
const MAX_CONFIRMATION_PROVIDER_TYPE_LENGTH = 32;
const SAFE_CONFIRMATION_PENDING_ID = /^[A-Za-z0-9_-]+$/;
const SAFE_CONFIRMATION_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const CONFIRMATION_ARTIFACT_TYPES = new Set<string>(HOME_CHAT_CONFIRMATION_ARTIFACT_TYPES);
const CONFIRMATION_ACTIONS = new Set<string>(HOME_CHAT_CONFIRMATION_ACTIONS);
const CONFIRMATION_RECEIPT_STATES = new Set(['succeeded', 'failed', 'cancelled', 'in_progress']);
const GENERATED_ARTIFACT_ID = /^art_[a-z0-9]{1,64}$/;
const ATTACHED_DOCUMENT_ID = /^doc_[a-f0-9]{32}$/;
const GENERATED_ARTIFACT_KINDS = new Set<string>(CHAT_ARTIFACT_KINDS);
const MAX_GENERATED_ARTIFACT_TITLE_LENGTH = 120;
const MAX_GENERATED_ARTIFACT_MIME_TYPE_LENGTH = 128;
const MAX_GENERATED_ARTIFACT_VERSION = 10_000;
const SAFE_MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

export interface HomeChatSessionSummary {
  id: string;
  title: string;
  preview: string;
  createdAt: string;
  updatedAt: string;
}

/** A meeting's Ask-tab conversation, listed beside home chats. */
export interface MeetingChatSummary {
  meetingId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface HomeChatPersistedMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  displayParts?: HomeChatDisplayPart[];
  createdAt: string;
}

export interface AppendHomeChatTurnInput {
  sessionId: string;
  userId: string;
  organizationId: string;
  userContent: string;
  assistantContent?: string;
  /** Files created this turn (`generated_artifact` parts) for the assistant message. */
  assistantDisplayParts?: HomeChatDisplayPart[];
}

export interface SyncHomeChatSessionInput {
  sessionId: string;
  userId: string;
  organizationId: string;
  messages: Array<{
    role: 'user' | 'assistant';
    content: string;
    displayParts?: HomeChatDisplayPart[];
  }>;
}

export function buildHomeChatResumeHistory(
  messages: HomeChatPersistedMessage[],
): Array<{ role: 'user' | 'assistant'; content: string }> {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
  }));
}

@Injectable()
export class HomeChatHistoryService {
  private readonly logger = new Logger(HomeChatHistoryService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  /**
   * Creates an empty session with a chosen title, e.g. a background job's
   * chat, so it isn't named after its first message. No-op if it exists.
   */
  async ensureSession(input: {
    sessionId: string;
    userId: string;
    organizationId: string;
    title: string;
  }): Promise<void> {
    await this.drizzle.db
      .insert(homeChatSessions)
      .values({
        id: input.sessionId,
        userId: input.userId,
        organizationId: input.organizationId,
        title: this.truncate(input.title, MAX_TITLE_LENGTH),
        preview: '',
      })
      .onConflictDoNothing();
  }

  async appendTurn(input: AppendHomeChatTurnInput): Promise<void> {
    const userContent = this.capContent(input.userContent);
    if (!userContent.trim()) {
      return;
    }

    const assistantContent = input.assistantContent
      ? this.capContent(input.assistantContent)
      : undefined;
    const assistantDisplayParts = this.sanitizeDisplayParts(
      input.assistantDisplayParts,
      'assistant',
    );
    const previewSource = assistantContent || userContent;

    const existing = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(
        and(eq(homeChatSessions.id, input.sessionId), eq(homeChatSessions.userId, input.userId)),
      )
      .limit(1);

    if (existing.length === 0) {
      await this.drizzle.db.insert(homeChatSessions).values({
        id: input.sessionId,
        userId: input.userId,
        organizationId: input.organizationId,
        title: this.truncate(userContent, MAX_TITLE_LENGTH),
        preview: this.truncate(previewSource, MAX_PREVIEW_LENGTH),
      });
    } else {
      await this.drizzle.db
        .update(homeChatSessions)
        .set({
          preview: this.truncate(previewSource, MAX_PREVIEW_LENGTH),
          updatedAt: new Date(),
        })
        .where(
          and(eq(homeChatSessions.id, input.sessionId), eq(homeChatSessions.userId, input.userId)),
        );
    }

    await this.drizzle.db.insert(homeChatMessages).values({
      sessionId: input.sessionId,
      userId: input.userId,
      role: 'user',
      content: userContent,
    });

    if (assistantContent?.trim() || assistantDisplayParts?.length) {
      await this.drizzle.db.insert(homeChatMessages).values({
        sessionId: input.sessionId,
        userId: input.userId,
        role: 'assistant',
        content: assistantContent ?? '',
        ...(assistantDisplayParts?.length ? { displayParts: assistantDisplayParts } : {}),
      });
    }

    await this.pruneSessions(input.userId, input.organizationId);
  }

  async syncSession(input: SyncHomeChatSessionInput): Promise<void> {
    const ownedArtifactIds = await this.findOwnedArtifactIds(
      input.messages.flatMap((message) => message.displayParts ?? []),
      input.userId,
      input.organizationId,
    );
    const messages = input.messages
      .map((message) => ({
        role: message.role,
        content: this.capContent(message.content),
        displayParts: this.sanitizeDisplayParts(message.displayParts, message.role, ownedArtifactIds),
      }))
      .filter(
        (message) =>
          (message.role === 'user' || message.role === 'assistant') &&
          (message.content.trim().length > 0 || Boolean(message.displayParts?.length)),
      );

    if (messages.length === 0) {
      return;
    }

    const firstUserMessage = messages.find((message) => message.role === 'user');
    const lastMessage = messages[messages.length - 1];
    const title = firstUserMessage
      ? this.truncate(firstUserMessage.content, MAX_TITLE_LENGTH)
      : 'Untitled chat';
    const preview = this.truncate(lastMessage.content, MAX_PREVIEW_LENGTH);

    const existing = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(
        and(
          eq(homeChatSessions.id, input.sessionId),
          eq(homeChatSessions.userId, input.userId),
          eq(homeChatSessions.organizationId, input.organizationId),
        ),
      )
      .limit(1);

    if (existing.length === 0) {
      await this.drizzle.db.insert(homeChatSessions).values({
        id: input.sessionId,
        userId: input.userId,
        organizationId: input.organizationId,
        title,
        preview,
      });
    } else {
      await this.drizzle.db
        .update(homeChatSessions)
        .set({
          preview,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(homeChatSessions.id, input.sessionId),
            eq(homeChatSessions.userId, input.userId),
            eq(homeChatSessions.organizationId, input.organizationId),
          ),
        );
    }

    await this.drizzle.db
      .delete(homeChatMessages)
      .where(
        and(
          eq(homeChatMessages.sessionId, input.sessionId),
          eq(homeChatMessages.userId, input.userId),
        ),
      );

    await this.drizzle.db.insert(homeChatMessages).values(
      messages.map((message) => ({
        sessionId: input.sessionId,
        userId: input.userId,
        role: message.role,
        content: message.content,
        displayParts: message.displayParts,
      })),
    );

    await this.pruneSessions(input.userId, input.organizationId);
  }

  async listSessions(
    userId: string,
    organizationId: string,
    limit = MAX_SESSIONS_PER_USER,
  ): Promise<HomeChatSessionSummary[]> {
    const rows = await this.drizzle.db
      .select({
        id: homeChatSessions.id,
        title: homeChatSessions.title,
        preview: homeChatSessions.preview,
        createdAt: homeChatSessions.createdAt,
        updatedAt: homeChatSessions.updatedAt,
      })
      .from(homeChatSessions)
      .where(
        and(
          eq(homeChatSessions.userId, userId),
          eq(homeChatSessions.organizationId, organizationId),
        ),
      )
      // Creation order: opening or continuing a chat must not reorder history.
      .orderBy(desc(homeChatSessions.createdAt))
      .limit(limit);

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      preview: row.preview,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  /** The user's meeting conversations in this organization, newest first. */
  async listMeetingChats(
    userId: string,
    organizationId: string,
    limit = MAX_MEETING_CHATS,
  ): Promise<MeetingChatSummary[]> {
    const startedAt = min(meetingConversations.createdAt);
    const rows = await this.drizzle.db
      .select({
        meetingId: meetingConversations.meetingId,
        title: meetings.title,
        createdAt: startedAt,
        updatedAt: max(meetingConversations.createdAt),
      })
      .from(meetingConversations)
      .innerJoin(meetings, eq(meetings.id, meetingConversations.meetingId))
      .where(
        and(
          eq(meetingConversations.userId, userId),
          eq(meetings.organizationId, organizationId),
        ),
      )
      .groupBy(meetingConversations.meetingId, meetings.title)
      .orderBy(desc(startedAt))
      .limit(limit);

    return rows.flatMap((row) =>
      row.createdAt && row.updatedAt
        ? [
            {
              meetingId: row.meetingId,
              title: row.title?.trim() || 'Untitled meeting',
              createdAt: row.createdAt.toISOString(),
              updatedAt: row.updatedAt.toISOString(),
            },
          ]
        : [],
    );
  }

  /** Delete the user's own conversation with a meeting's agent. */
  async deleteMeetingChat(
    meetingId: string,
    userId: string,
    organizationId: string,
  ): Promise<boolean> {
    const meeting = await this.drizzle.db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.organizationId, organizationId)))
      .limit(1);
    if (meeting.length === 0) return false;

    const deleted = await this.drizzle.db
      .delete(meetingConversations)
      .where(
        and(
          eq(meetingConversations.meetingId, meetingId),
          eq(meetingConversations.userId, userId),
        ),
      )
      .returning({ id: meetingConversations.id });
    return deleted.length > 0;
  }

  async renameSession(
    sessionId: string,
    userId: string,
    organizationId: string,
    title: string,
  ): Promise<boolean> {
    const renamed = await this.drizzle.db
      .update(homeChatSessions)
      .set({ title: this.truncate(title, MAX_TITLE_LENGTH) })
      .where(
        and(
          eq(homeChatSessions.id, sessionId),
          eq(homeChatSessions.userId, userId),
          eq(homeChatSessions.organizationId, organizationId),
        ),
      )
      .returning({ id: homeChatSessions.id });
    return renamed.length > 0;
  }

  async getSessionMessages(
    sessionId: string,
    userId: string,
    organizationId: string,
  ): Promise<HomeChatPersistedMessage[]> {
    const session = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(
        and(
          eq(homeChatSessions.id, sessionId),
          eq(homeChatSessions.userId, userId),
          eq(homeChatSessions.organizationId, organizationId),
        ),
      )
      .limit(1);

    if (session.length === 0) {
      throw new NotFoundException('Home chat session not found');
    }

    const rows = await this.drizzle.db
      .select({
        id: homeChatMessages.id,
        role: homeChatMessages.role,
        content: homeChatMessages.content,
        displayParts: homeChatMessages.displayParts,
        createdAt: homeChatMessages.createdAt,
      })
      .from(homeChatMessages)
      .where(and(eq(homeChatMessages.sessionId, sessionId), eq(homeChatMessages.userId, userId)))
      .orderBy(asc(homeChatMessages.createdAt));

    return rows.map((row) => {
      const displayParts = this.sanitizeDisplayParts(row.displayParts, row.role);
      return {
        id: row.id,
        role: row.role,
        content: row.content,
        ...(displayParts?.length ? { displayParts } : {}),
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  async sessionExists(
    sessionId: string,
    userId: string,
    organizationId: string,
  ): Promise<boolean> {
    const rows = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(
        and(
          eq(homeChatSessions.id, sessionId),
          eq(homeChatSessions.userId, userId),
          eq(homeChatSessions.organizationId, organizationId),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /** Delete one of the user's sessions; its messages cascade. */
  async deleteSession(sessionId: string, userId: string, organizationId: string): Promise<boolean> {
    const deleted = await this.drizzle.db
      .delete(homeChatSessions)
      .where(
        and(
          eq(homeChatSessions.id, sessionId),
          eq(homeChatSessions.userId, userId),
          eq(homeChatSessions.organizationId, organizationId),
        ),
      )
      .returning({ id: homeChatSessions.id });
    return deleted.length > 0;
  }

  async pruneSessions(userId: string, organizationId: string): Promise<void> {
    const sessions = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(
        and(
          eq(homeChatSessions.userId, userId),
          eq(homeChatSessions.organizationId, organizationId),
        ),
      )
      .orderBy(desc(homeChatSessions.updatedAt));

    const staleSessionIds = sessions.slice(MAX_SESSIONS_PER_USER).map((session) => session.id);
    if (staleSessionIds.length === 0) {
      return;
    }

    await this.drizzle.db
      .delete(homeChatSessions)
      .where(inArray(homeChatSessions.id, staleSessionIds));

    this.logger.debug(
      `[HomeChatHistory] Pruned ${staleSessionIds.length} stale session(s) for user ${userId}`,
    );
  }

  /**
   * Ids of `generated_artifact` parts that belong to this user. A synced
   * session must not point at someone else's file, even though reads are
   * owner-checked again on fetch.
   */
  private async findOwnedArtifactIds(
    displayParts: unknown[],
    userId: string,
    organizationId: string,
  ): Promise<Set<string>> {
    const candidateIds = [
      ...new Set(
        displayParts
          .map((part) =>
            part && typeof part === 'object' && !Array.isArray(part)
              ? (part as Record<string, unknown>)
              : null,
          )
          .filter((part) => part?.type === 'generated_artifact')
          .map((part) => (typeof part?.artifactId === 'string' ? part.artifactId.trim() : ''))
          .filter((id) => GENERATED_ARTIFACT_ID.test(id)),
      ),
    ];
    if (candidateIds.length === 0) {
      return new Set();
    }

    const rows = await this.drizzle.db
      .select({ id: chatArtifacts.id })
      .from(chatArtifacts)
      .where(
        and(
          inArray(chatArtifacts.id, candidateIds),
          eq(chatArtifacts.userId, userId),
          eq(chatArtifacts.organizationId, organizationId),
        ),
      );
    return new Set(rows.map((row) => row.id));
  }

  private capContent(content: string): string {
    const trimmed = content.trim();
    if (trimmed.length <= MAX_MESSAGE_LENGTH) {
      return trimmed;
    }
    return `${trimmed.slice(0, MAX_MESSAGE_LENGTH)}...`;
  }

  /**
   * @param ownedArtifactIds When given, `generated_artifact` parts are kept
   * only if their id is in the set (client-synced sessions). Server-written
   * parts come from this user's own tool calls and skip the lookup.
   */
  private sanitizeDisplayParts(
    displayParts: unknown,
    role: 'user' | 'assistant',
    ownedArtifactIds?: ReadonlySet<string>,
  ): HomeChatDisplayPart[] | undefined {
    if (!Array.isArray(displayParts) || displayParts.length === 0) {
      return undefined;
    }

    let remainingTextLength = MAX_DISPLAY_TEXT_LENGTH;
    const sanitized: HomeChatDisplayPart[] = [];
    for (const candidate of displayParts.slice(0, MAX_DISPLAY_PARTS)) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        continue;
      }
      const part = candidate as Record<string, unknown>;

      if (part.type === 'pasted_text') {
        if (role !== 'user' || remainingTextLength <= 0) {
          continue;
        }
        if (typeof part.text !== 'string') {
          continue;
        }
        const text = part.text.slice(0, remainingTextLength);
        if (!text.trim()) {
          continue;
        }
        const label =
          (typeof part.label === 'string'
            ? part.label.trim().slice(0, MAX_DISPLAY_LABEL_LENGTH)
            : '') || 'Pasted text';
        sanitized.push({ type: 'pasted_text', label, text });
        remainingTextLength -= text.length;
        continue;
      }

      if (part.type === 'attached_document') {
        if (role !== 'user') {
          continue;
        }
        const name = typeof part.name === 'string' ? part.name.trim().slice(0, 255) : '';
        if (
          typeof part.documentId !== 'string' ||
          !ATTACHED_DOCUMENT_ID.test(part.documentId) ||
          !name
        ) {
          continue;
        }
        sanitized.push({ type: 'attached_document', documentId: part.documentId, name });
        continue;
      }

      if (part.type === 'follow_up_suggestions') {
        if (role !== 'assistant') {
          continue;
        }
        const suggestions = Array.isArray(part.suggestions)
          ? part.suggestions
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.replace(/\s+/g, ' ').trim().slice(0, 48))
              .filter((item) => item.length > 0)
              .slice(0, 3)
          : [];
        if (suggestions.length < 2) {
          continue;
        }
        sanitized.push({ type: 'follow_up_suggestions', suggestions });
        continue;
      }

      if (part.type === 'generated_artifact') {
        if (role !== 'assistant') {
          continue;
        }
        const generated = this.sanitizeGeneratedArtifactPart(part);
        if (generated && (!ownedArtifactIds || ownedArtifactIds.has(generated.artifactId))) {
          sanitized.push(generated);
        }
        continue;
      }

      if (part.type === 'assistant_confirmation_receipt') {
        if (role !== 'assistant') {
          continue;
        }
        const pendingId =
          typeof part.pendingId === 'string'
            ? part.pendingId.trim().slice(0, MAX_CONFIRMATION_PENDING_ID_LENGTH)
            : '';
        const state = typeof part.state === 'string' ? part.state : '';
        if (
          !SAFE_CONFIRMATION_PENDING_ID.test(pendingId) ||
          !CONFIRMATION_RECEIPT_STATES.has(state) ||
          typeof part.retryable !== 'boolean'
        ) {
          continue;
        }

        sanitized.push({
          type: 'assistant_confirmation_receipt',
          pendingId,
          state: state as Extract<
            HomeChatDisplayPart,
            { type: 'assistant_confirmation_receipt' }
          >['state'],
          retryable: part.retryable,
        });
        continue;
      }

      if (role !== 'assistant' || part.type !== 'assistant_confirmation') {
        continue;
      }
      const pendingId =
        typeof part.pendingId === 'string'
          ? part.pendingId.trim().slice(0, MAX_CONFIRMATION_PENDING_ID_LENGTH)
          : '';
      const toolName =
        typeof part.toolName === 'string'
          ? part.toolName.trim().slice(0, MAX_CONFIRMATION_TOOL_NAME_LENGTH)
          : '';
      const artifactType = typeof part.artifactType === 'string' ? part.artifactType : '';
      if (
        part.confirmationState !== 'pending' ||
        !SAFE_CONFIRMATION_PENDING_ID.test(pendingId) ||
        !SAFE_CONFIRMATION_TOOL_NAME.test(toolName) ||
        !CONFIRMATION_ARTIFACT_TYPES.has(artifactType)
      ) {
        continue;
      }

      const previewInput =
        part.preview && typeof part.preview === 'object' && !Array.isArray(part.preview)
          ? (part.preview as Record<string, unknown>)
          : {};
      const preview: Extract<HomeChatDisplayPart, { type: 'assistant_confirmation' }>['preview'] =
        {};
      if (
        typeof previewInput.action === 'string' &&
        CONFIRMATION_ACTIONS.has(previewInput.action)
      ) {
        preview.action = previewInput.action as NonNullable<typeof preview.action>;
      }
      const title =
        typeof previewInput.title === 'string'
          ? previewInput.title.trim().slice(0, MAX_CONFIRMATION_TITLE_LENGTH)
          : '';
      if (title) preview.title = title;
      const description =
        typeof previewInput.description === 'string'
          ? previewInput.description.trim().slice(0, MAX_CONFIRMATION_DESCRIPTION_LENGTH)
          : '';
      if (description) preview.description = description;
      const providerType =
        typeof previewInput.providerType === 'string'
          ? previewInput.providerType.trim().slice(0, MAX_CONFIRMATION_PROVIDER_TYPE_LENGTH)
          : '';
      if (providerType) preview.providerType = providerType;
      if (typeof previewInput.destructive === 'boolean') {
        preview.destructive = previewInput.destructive;
      }
      if (typeof previewInput.requiresConfirmation === 'boolean') {
        preview.requiresConfirmation = previewInput.requiresConfirmation;
      }

      sanitized.push({
        type: 'assistant_confirmation',
        pendingId,
        artifactType: artifactType as Extract<
          HomeChatDisplayPart,
          { type: 'assistant_confirmation' }
        >['artifactType'],
        toolName,
        preview,
        confirmationState: 'pending',
      });
    }
    return sanitized.length > 0 ? sanitized : undefined;
  }

  private sanitizeGeneratedArtifactPart(
    part: Record<string, unknown>,
  ): HomeChatGeneratedArtifactDisplayPart | null {
    const artifactId = typeof part.artifactId === 'string' ? part.artifactId.trim() : '';
    const kind = typeof part.kind === 'string' ? part.kind : '';
    const title =
      typeof part.title === 'string'
        ? part.title.replace(/\s+/g, ' ').trim().slice(0, MAX_GENERATED_ARTIFACT_TITLE_LENGTH)
        : '';
    const mimeType =
      typeof part.mimeType === 'string'
        ? part.mimeType.trim().slice(0, MAX_GENERATED_ARTIFACT_MIME_TYPE_LENGTH)
        : '';
    const version = part.version;
    if (
      !GENERATED_ARTIFACT_ID.test(artifactId) ||
      !GENERATED_ARTIFACT_KINDS.has(kind) ||
      !title ||
      !SAFE_MIME_TYPE.test(mimeType) ||
      typeof version !== 'number' ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > MAX_GENERATED_ARTIFACT_VERSION
    ) {
      return null;
    }
    return {
      type: 'generated_artifact',
      artifactId,
      kind: kind as HomeChatGeneratedArtifactDisplayPart['kind'],
      title,
      version,
      mimeType,
    };
  }

  private truncate(content: string, maxLength: number): string {
    const trimmed = content.trim();
    if (trimmed.length <= maxLength) {
      return trimmed;
    }
    return `${trimmed.slice(0, maxLength - 3)}...`;
  }
}
