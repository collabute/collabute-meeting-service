import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  homeChatMessages,
  homeChatSessions,
  type HomeChatDisplayPart,
} from '../database/schema/home-chat';

const MAX_SESSIONS_PER_USER = 3;
const MAX_TITLE_LENGTH = 60;
const MAX_PREVIEW_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_DISPLAY_PARTS = 3;
const MAX_DISPLAY_LABEL_LENGTH = 160;
const MAX_DISPLAY_TEXT_LENGTH = 100_000;

export interface HomeChatSessionSummary {
  id: string;
  title: string;
  preview: string;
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

@Injectable()
export class HomeChatHistoryService {
  private readonly logger = new Logger(HomeChatHistoryService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  async appendTurn(input: AppendHomeChatTurnInput): Promise<void> {
    const userContent = this.capContent(input.userContent);
    if (!userContent.trim()) {
      return;
    }

    const assistantContent = input.assistantContent
      ? this.capContent(input.assistantContent)
      : undefined;
    const previewSource = assistantContent ?? userContent;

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

    if (assistantContent?.trim()) {
      await this.drizzle.db.insert(homeChatMessages).values({
        sessionId: input.sessionId,
        userId: input.userId,
        role: 'assistant',
        content: assistantContent,
      });
    }

    await this.pruneSessions(input.userId);
  }

  async syncSession(input: SyncHomeChatSessionInput): Promise<void> {
    const messages = input.messages
      .filter(
        (message) =>
          (message.role === 'user' || message.role === 'assistant') &&
          message.content.trim().length > 0,
      )
      .map((message) => ({
        role: message.role,
        content: this.capContent(message.content),
        displayParts:
          message.role === 'user' ? this.sanitizeDisplayParts(message.displayParts) : undefined,
      }));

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
        and(eq(homeChatSessions.id, input.sessionId), eq(homeChatSessions.userId, input.userId)),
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
          and(eq(homeChatSessions.id, input.sessionId), eq(homeChatSessions.userId, input.userId)),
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

    await this.pruneSessions(input.userId);
  }

  async listSessions(
    userId: string,
    limit = MAX_SESSIONS_PER_USER,
  ): Promise<HomeChatSessionSummary[]> {
    const rows = await this.drizzle.db
      .select({
        id: homeChatSessions.id,
        title: homeChatSessions.title,
        preview: homeChatSessions.preview,
        updatedAt: homeChatSessions.updatedAt,
      })
      .from(homeChatSessions)
      .where(eq(homeChatSessions.userId, userId))
      .orderBy(desc(homeChatSessions.updatedAt))
      .limit(limit);

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      preview: row.preview,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async getSessionMessages(sessionId: string, userId: string): Promise<HomeChatPersistedMessage[]> {
    const session = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(and(eq(homeChatSessions.id, sessionId), eq(homeChatSessions.userId, userId)))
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

    return rows.map((row) => ({
      id: row.id,
      role: row.role,
      content: row.content,
      ...(row.displayParts?.length ? { displayParts: row.displayParts } : {}),
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async pruneSessions(userId: string): Promise<void> {
    const sessions = await this.drizzle.db
      .select({ id: homeChatSessions.id })
      .from(homeChatSessions)
      .where(eq(homeChatSessions.userId, userId))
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

  private capContent(content: string): string {
    const trimmed = content.trim();
    if (trimmed.length <= MAX_MESSAGE_LENGTH) {
      return trimmed;
    }
    return `${trimmed.slice(0, MAX_MESSAGE_LENGTH)}...`;
  }

  private sanitizeDisplayParts(
    displayParts: HomeChatDisplayPart[] | undefined,
  ): HomeChatDisplayPart[] | undefined {
    if (!displayParts?.length) {
      return undefined;
    }

    let remainingTextLength = MAX_DISPLAY_TEXT_LENGTH;
    const sanitized: HomeChatDisplayPart[] = [];
    for (const part of displayParts.slice(0, MAX_DISPLAY_PARTS)) {
      if (part.type !== 'pasted_text' || remainingTextLength <= 0) {
        continue;
      }
      const text = part.text.slice(0, remainingTextLength);
      if (!text.trim()) {
        continue;
      }
      const label = part.label.trim().slice(0, MAX_DISPLAY_LABEL_LENGTH) || 'Pasted text';
      sanitized.push({ type: 'pasted_text', label, text });
      remainingTextLength -= text.length;
    }
    return sanitized.length > 0 ? sanitized : undefined;
  }

  private truncate(content: string, maxLength: number): string {
    const trimmed = content.trim();
    if (trimmed.length <= maxLength) {
      return trimmed;
    }
    return `${trimmed.slice(0, maxLength - 3)}...`;
  }
}
