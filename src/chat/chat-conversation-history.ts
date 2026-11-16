import type { UserContext, ChatMessageInput } from './chat.types';
import {
  type ConversationSummary,
  CONVERSATION_SUMMARY_KEY_PREFIX,
  CONVERSATION_SUMMARY_TTL_SECONDS,
  SUMMARY_TRIGGER_MESSAGE_COUNT,
  splitHistoryForSummary,
  summarizeHistory,
} from './conversation-summary';
import { RUN_CONVERSATION_KEY_PREFIX, RUN_KEY_PREFIX } from './run.types';
import { getConversationScopeKey } from './chat-conversation-scope';
import type {
  HomeChatGeneratedArtifactDisplayPart,
  HomeChatDisplayPart,
} from '../database/schema/home-chat';
import { CHAT_ARTIFACT_KINDS } from './artifacts/artifact.types';
import type { ChatService } from './chat.service';

/**
 * Conversation history and summary in Redis, client-sent history merging,
 * and persisting home-chat turns (with their generated artifacts). Split out
 * of ChatService.
 */

export const DELETED_HOME_CHAT_TTL_SECONDS = 7 * 24 * 60 * 60;

// Marks a home chat the user deleted, so late syncs and memory extraction skip it.
export const DELETED_HOME_CHAT_KEY_PREFIX = 'chat:deleted:';

export const CLIENT_HISTORY_MAX_MESSAGES = 20;

/** One conversation per user per meeting for the meeting's Ask tab. */
export function meetingChatConversationId(meetingId: string, userId: string): string {
  return `meeting_chat_${meetingId}_${userId}`;
}

export const CLIENT_HISTORY_MAX_MESSAGE_LENGTH = 4000;

export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

export async function getConversationHistory(
  svc: ChatService,
  conversationId: string,
): Promise<ConversationMessage[]> {
  // Check if Redis is available before attempting to retrieve history
  if (!svc.redis.isAvailable()) {
    svc.logger.warn(
      `[ConversationHistory] Redis not available, cannot retrieve history for ${conversationId}`,
    );
    return [];
  }

  try {
    const key = `chat:history:${conversationId}`;
    const data = await svc.redis.get(key);
    if (data) {
      const history = JSON.parse(data) as ConversationMessage[];
      svc.logger.debug(
        `[ConversationHistory] Retrieved ${history.length} messages for ${conversationId}`,
      );
      return history;
    }
    svc.logger.debug(
      `[ConversationHistory] No existing history for ${conversationId} (new conversation)`,
    );
  } catch (error) {
    svc.logger.error(
      `[ConversationHistory] Failed to retrieve history for ${conversationId}: ${error}`,
    );
  }
  return [];
}

export function normalizeClientHistoryMessage(
  svc: ChatService,
  message: ConversationMessage,
  userContext: UserContext,
  conversationId: string,
): ConversationMessage | null {
  if (message.role !== 'user' && message.role !== 'assistant') {
    return null;
  }

  const content = svc
    .sanitizeUntrustedText(String(message.content ?? ''), {
      source: 'conversation_history',
      userContext,
      traceId: conversationId,
      // An earlier message of the user's own keeps the code they pasted in it.
      userMessage: message.role === 'user',
    })
    .trim();

  if (!content) {
    return null;
  }

  return {
    role: message.role,
    content:
      content.length > CLIENT_HISTORY_MAX_MESSAGE_LENGTH
        ? `${content.slice(0, CLIENT_HISTORY_MAX_MESSAGE_LENGTH)}...`
        : content,
  };
}

export function mergeClientHistory(
  svc: ChatService,
  serverHistory: ConversationMessage[],
  clientHistory: ConversationMessage[],
  currentMessage: string,
  userContext: UserContext,
  conversationId: string,
): ConversationMessage[] {
  const normalizedClientHistory = clientHistory
    .slice(-CLIENT_HISTORY_MAX_MESSAGES)
    .map((message) => svc.normalizeClientHistoryMessage(message, userContext, conversationId))
    .filter((message): message is ConversationMessage => message !== null)
    .filter(
      (message, index, messages) =>
        index !== messages.length - 1 ||
        message.role !== 'user' ||
        message.content.trim() !== currentMessage.trim(),
    );

  if (normalizedClientHistory.length === 0) {
    return serverHistory;
  }

  if (serverHistory.length === 0) {
    svc.logger.warn(
      `[ConversationHistory] Using ${normalizedClientHistory.length} client-provided messages for ${conversationId} because stored history is empty`,
    );
    return normalizedClientHistory;
  }

  const merged = [...serverHistory];
  const seen = new Set(serverHistory.map((message) => `${message.role}\u0000${message.content}`));
  let appended = 0;

  for (const message of normalizedClientHistory) {
    const key = `${message.role}\u0000${message.content}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(message);
    appended += 1;
  }

  if (appended > 0) {
    svc.logger.warn(
      `[ConversationHistory] Appended ${appended} client-provided messages for ${conversationId} because stored history was stale`,
    );
  }

  return merged;
}

export async function getConversationSummary(
  svc: ChatService,
  conversationId: string,
): Promise<ConversationSummary | null> {
  if (!svc.redis.isAvailable()) {
    return null;
  }

  try {
    const data = await svc.redis.get(`${CONVERSATION_SUMMARY_KEY_PREFIX}${conversationId}`);
    return data ? (JSON.parse(data) as ConversationSummary) : null;
  } catch (error) {
    svc.logger.error(
      `[ConversationSummary] Failed to retrieve summary for ${conversationId}: ${error}`,
    );
    return null;
  }
}

export async function saveConversationSummary(
  svc: ChatService,
  conversationId: string,
  summary: ConversationSummary,
): Promise<void> {
  if (!svc.redis.isAvailable()) {
    return;
  }

  try {
    await svc.redis.set(
      `${CONVERSATION_SUMMARY_KEY_PREFIX}${conversationId}`,
      JSON.stringify(summary),
      CONVERSATION_SUMMARY_TTL_SECONDS,
    );
  } catch (error) {
    svc.logger.error(
      `[ConversationSummary] Failed to save summary for ${conversationId}: ${error}`,
    );
  }
}

export async function prepareConversationContext(
  svc: ChatService,
  conversationId: string,
  history: ConversationMessage[],
): Promise<{ history: ConversationMessage[]; summary: ConversationSummary | null }> {
  const existingSummary = await getConversationSummary(svc, conversationId);

  if (history.length <= SUMMARY_TRIGGER_MESSAGE_COUNT) {
    return {
      history,
      summary: existingSummary,
    };
  }

  const { messagesToSummarize, verbatimMessages } = splitHistoryForSummary(history);
  if (messagesToSummarize.length === 0) {
    return {
      history: verbatimMessages,
      summary: existingSummary,
    };
  }

  const summary = await summarizeHistory({
    messages: messagesToSummarize,
    aiService: svc.aiService,
    existingSummary,
  });

  await saveConversationSummary(svc, conversationId, summary);

  return {
    history: verbatimMessages,
    summary,
  };
}

export async function saveConversationHistory(
  svc: ChatService,
  conversationId: string,
  history: ConversationMessage[],
): Promise<void> {
  if (!svc.redis.isAvailable()) {
    svc.logger.warn(
      `[ConversationHistory] Redis not available, cannot save history for ${conversationId}`,
    );
    return;
  }

  try {
    const key = `chat:history:${conversationId}`;
    const MAX_MESSAGE_LENGTH = 4000;
    const sanitizedHistory = history.map((msg) => ({
      ...msg,
      content: svc.sanitizeUntrustedText(
        msg.content.length > MAX_MESSAGE_LENGTH
          ? msg.content.slice(0, MAX_MESSAGE_LENGTH) + '...'
          : msg.content,
        // A user message was cleaned when it arrived. Stripping the HTML it
        // was allowed to keep would lose it on the next turn, and the stored
        // copy would no longer match the one the client sends back.
        { userMessage: msg.role === 'user' },
      ),
    }));
    const preparedContext = await svc.prepareConversationContext(conversationId, sanitizedHistory);
    await svc.redis.set(key, JSON.stringify(preparedContext.history), 86400);
    svc.logger.debug(
      `[ConversationHistory] Saved ${preparedContext.history.length} messages for ${conversationId}`,
    );
  } catch (error) {
    svc.logger.error(
      `[ConversationHistory] Failed to save history for ${conversationId}: ${error}`,
    );
  }
}

export async function markHomeChatDeleted(svc: ChatService, conversationId: string): Promise<void> {
  if (!svc.redis.isAvailable()) return;
  try {
    await svc.redis.set(
      `${DELETED_HOME_CHAT_KEY_PREFIX}${conversationId}`,
      '1',
      DELETED_HOME_CHAT_TTL_SECONDS,
    );
  } catch (error) {
    svc.logger.warn(`[HomeChatHistory] Failed to mark ${conversationId} deleted: ${error}`);
  }
}

export async function isHomeChatDeleted(
  svc: ChatService,
  conversationId: string,
): Promise<boolean> {
  if (!svc.redis.isAvailable()) return false;
  try {
    return await svc.redis.exists(`${DELETED_HOME_CHAT_KEY_PREFIX}${conversationId}`);
  } catch {
    return false;
  }
}

export async function clearConversationCache(
  svc: ChatService,
  conversationId: string,
): Promise<void> {
  if (!svc.redis.isAvailable()) return;
  try {
    const runIndexKey = `${RUN_CONVERSATION_KEY_PREFIX}${conversationId}`;
    const runIds = await svc.redis.lrange(runIndexKey, 0, -1);
    const keys = [
      `chat:history:${conversationId}`,
      `${CONVERSATION_SUMMARY_KEY_PREFIX}${conversationId}`,
      getConversationScopeKey(conversationId),
      runIndexKey,
      ...runIds.map((entry) => `${RUN_KEY_PREFIX}${parseRunIndexEntry(entry)}`),
    ];
    await Promise.all(keys.map((key) => svc.redis.del(key)));
  } catch (error) {
    svc.logger.warn(`[HomeChatHistory] Failed to clear cache for ${conversationId}: ${error}`);
  }
}

/** Run index entries are written with lpushJSON, so ids may be JSON strings. */
export function parseRunIndexEntry(entry: string): string {
  try {
    const parsed: unknown = JSON.parse(entry);
    return typeof parsed === 'string' ? parsed : entry;
  } catch {
    return entry;
  }
}

export function resolveHomeChatUserContent(input: ChatMessageInput, textContent: string): string {
  if (textContent.trim()) {
    return textContent;
  }

  const hasAttachments = input.parts?.some((part) => part.type === 'file') ?? false;
  if (hasAttachments) {
    return '[Message with attachments]';
  }

  return textContent;
}

/** History display part for a file createArtifact made this turn. */
export function toGeneratedArtifactDisplayPart(
  toolName: string,
  result: Record<string, unknown>,
): HomeChatGeneratedArtifactDisplayPart | null {
  if (toolName !== 'createArtifact' || result.status !== 'ready') return null;
  const { artifactId, kind, title, version, mimeType } = result;
  if (
    typeof artifactId !== 'string' ||
    typeof kind !== 'string' ||
    !(CHAT_ARTIFACT_KINDS as readonly string[]).includes(kind) ||
    typeof title !== 'string' ||
    typeof version !== 'number' ||
    typeof mimeType !== 'string'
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

export async function persistHomeChatTurnIfNeeded(
  svc: ChatService,
  input: ChatMessageInput,
  conversationId: string,
  userContext: UserContext,
  userContent: string,
  assistantContent: string,
  assistantDisplayParts: HomeChatDisplayPart[] = [],
): Promise<void> {
  if (input.meetingId) {
    return;
  }

  const resolvedUserContent = resolveHomeChatUserContent(input, userContent);
  try {
    if (await svc.isHomeChatDeleted(conversationId)) {
      return;
    }
    await svc.homeChatHistory.appendTurn({
      sessionId: conversationId,
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      userContent: resolvedUserContent,
      assistantContent,
      ...(assistantDisplayParts.length > 0 ? { assistantDisplayParts } : {}),
    });
  } catch (error) {
    svc.logger.warn(`[HomeChatHistory] Failed to persist turn for ${conversationId}: ${error}`);
  }
}
