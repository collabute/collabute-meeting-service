import type { ChatMessageInput, MessagePart } from './chat.types';
import { type ChatMessageKind, cleanChatMessage } from './chat-message-cleaning';
import { buildAttachedDocumentsNote } from './chat-system-prompt';
import type { ChatToolSessionContext } from './chat-service.types';
import type { ConversationScopeMemory } from './pending-disambiguation.types';
import { checkForInjection } from './injection-guard';
import type { ChatService } from './chat.service';

/**
 * Turning a chat request into model input: the user's text, pasted-text
 * sources, attached files and images, and the durable copy kept in history.
 * Split out of ChatService.
 */

export const MAX_EXTRACTED_FILE_TEXT_CHARS = 100_000;

/** What the injection guard's full rules find in a text. */
export const inspectWithFullRules = (text: string) => checkForInjection(text);

/**
 * Extract text content from input (either from message field or text parts)
 */
export function extractTextFromInput(input: ChatMessageInput): string {
  // If message field is provided, use it
  if (input.message && input.message.trim()) {
    return input.message;
  }

  // Otherwise, extract from text parts
  if (input.parts) {
    const textParts = input.parts
      .filter((p): p is MessagePart & { type: 'text' } => p.type === 'text')
      .map((p) => p.text);
    return textParts.join('\n');
  }

  return '';
}

export function parsePastedTextPart(text: string): { label: string; text: string } | null {
  const webMatch = text.match(/^\[pasted_text label="([^"]*)"\]\n([\s\S]*)\n\[\/pasted_text\]$/);
  const desktopMatch = text.match(
    /^\[pasted_text:\s*([^\]\r\n]+)\]\n([\s\S]*)\n\[\/pasted_text\]$/,
  );
  const match = webMatch ?? desktopMatch;
  if (!match?.[2]?.trim()) return null;
  return {
    label: (match[1]?.trim() || 'Pasted text').slice(0, 300),
    text: match[2],
  };
}

export function extractPastedTextSources(
  input: ChatMessageInput,
): Array<{ index: number; label: string; text: string }> {
  const sources: Array<{ index: number; label: string; text: string }> = [];
  for (const part of input.parts ?? []) {
    if (part.type !== 'text') continue;
    const parsed = parsePastedTextPart(part.text);
    if (!parsed) continue;
    sources.push({
      index: sources.length,
      label: parsed.label,
      text: parsed.text,
    });
  }
  return sources;
}

export function stripAssistantHintBlocks(text: string): string {
  return text.replace(/\[assistant_hint\][\s\S]*?\[\/assistant_hint\]/gi, '').trim();
}

export function extractNonPastedTextFromInput(input: ChatMessageInput): string {
  const text = input.message?.trim()
    ? input.message
    : (input.parts ?? [])
        .filter(
          (part): part is MessagePart & { type: 'text' } =>
            part.type === 'text' && parsePastedTextPart(part.text) === null,
        )
        .map((part) => part.text)
        .join('\n');
  return stripAssistantHintBlocks(text);
}

export function buildDurableUserContent(
  svc: ChatService,
  input: ChatMessageInput,
  fullText: string,
  pastedTexts: Array<{ label: string; text: string }>,
): string {
  if (pastedTexts.length === 0) {
    return stripAssistantHintBlocks(fullText) || fullText;
  }
  const instruction =
    svc.extractNonPastedTextFromInput(input).trim() ||
    'Use the attached pasted text as my request and context.';
  const attachmentSummary = pastedTexts
    .map(
      (source, index) =>
        `[Pasted text ${index + 1}: "${source.label}", ${source.text.length} characters]`,
    )
    .join('\n');
  return `${instruction}\n\n${attachmentSummary}`;
}

/**
 * Build multimodal content for AI SDK from message parts
 * Returns string for text-only messages, or array of content parts for multimodal
 */
export async function buildMultimodalContent(
  svc: ChatService,
  input: ChatMessageInput,
  messageKind: ChatMessageKind = 'guarded',
): Promise<
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image'; image: string }
      | { type: 'file'; data: string; mediaType: string }
    >
> {
  // If no parts, return the message string directly
  // The message is cleaned by kind (chat-message-cleaning.ts). Text parts
  // are pasted-text cards and what the app attached: in a typed turn they
  // get the rules for a user's message, otherwise the full rules.
  const cleanMessage = (text: string) =>
    cleanChatMessage(
      text,
      messageKind,
      (piece, userMessage) => svc.sanitizeUntrustedText(piece, { userMessage }),
      inspectWithFullRules,
    );
  const cleanPart = (text: string) =>
    svc.sanitizeUntrustedText(text, { userMessage: messageKind === 'chat' });
  if (!input.parts || input.parts.length === 0) {
    return cleanMessage(input.message || '');
  }

  // Check if there are any file parts
  const hasFiles = input.parts.some((p) => p.type === 'file');

  // If no files, just return text content
  if (!hasFiles) {
    return input.message?.trim()
      ? cleanMessage(input.message)
      : cleanPart(svc.extractTextFromInput(input));
  }

  // Build multimodal content array
  const contentParts: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; image: string }
    | { type: 'file'; data: string; mediaType: string }
  > = [];

  for (const part of input.parts) {
    if (part.type === 'text') {
      contentParts.push({ type: 'text', text: cleanPart(part.text) });
    } else if (part.type === 'file') {
      if (part.mediaType.startsWith('image/')) {
        contentParts.push({
          type: 'file',
          data: part.url,
          mediaType: 'image',
        });
      } else {
        const extractedFileText = await buildTextPartFromFile(svc, part);
        if (extractedFileText) {
          contentParts.push(extractedFileText);
        }
      }
    }
  }

  // If message field is also provided, prepend it as text
  if (input.message && input.message.trim()) {
    contentParts.unshift({ type: 'text', text: cleanMessage(input.message) });
  }

  return contentParts;
}

export async function buildFinalUserMessageContent(
  svc: ChatService,
  input: ChatMessageInput,
  resolvedText: string,
  messageKind: ChatMessageKind = 'guarded',
): Promise<
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image'; image: string }
      | { type: 'file'; data: string; mediaType: string }
    >
  | null
> {
  const normalizedInput: ChatMessageInput = {
    ...input,
    message: input.parts?.length && !input.message ? undefined : resolvedText,
  };
  const content = await svc.buildMultimodalContent(normalizedInput, messageKind);
  const attachedNote = buildAttachedDocumentsNote(input.documents);

  if (typeof content === 'string') {
    if (!content.trim()) return null;
    return attachedNote ? `${content}\n\n${attachedNote}` : content;
  }

  if (!Array.isArray(content) || content.length === 0) {
    return null;
  }

  const hasNonEmptyText = content.some(
    (part) => part.type === 'text' && part.text.trim().length > 0,
  );

  if (!hasNonEmptyText) {
    content.unshift({ type: 'text', text: resolvedText.trim() });
  }
  if (attachedNote) {
    content.push({ type: 'text', text: attachedNote });
  }

  const finalHasText = content.some((part) => part.type === 'text' && part.text.trim().length > 0);
  return finalHasText ? content : null;
}

export async function buildTextPartFromFile(
  svc: ChatService,
  part: Extract<MessagePart, { type: 'file' }>,
): Promise<{ type: 'text'; text: string } | null> {
  const label = part.filename?.trim() || part.mediaType;
  const buffer = decodeDataUrl(part.url);

  if (buffer && svc.fileProcessing.isSupportedFileType(part.mediaType)) {
    const extracted = await svc.fileProcessing.extractText(buffer, part.mediaType, part.filename);
    const trimmed = extracted.text.trim();

    if (trimmed) {
      const safeText =
        trimmed.length > MAX_EXTRACTED_FILE_TEXT_CHARS
          ? `${trimmed.slice(0, MAX_EXTRACTED_FILE_TEXT_CHARS)}\n\n[... content truncated — file too large to include in full]`
          : trimmed;

      return {
        type: 'text',
        text: svc.sanitizeUntrustedText(`Attached file: ${label}\n\n${safeText}`),
      };
    }
  }

  return {
    type: 'text',
    text: svc.sanitizeUntrustedText(
      `Attached file: ${label}\n\n[This file could not be read as inline text, so please ask the user for a different format if you need to inspect its contents.]`,
    ),
  };
}

export function decodeDataUrl(dataUrl: string): Buffer | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    return null;
  }

  return Buffer.from(match[2], 'base64');
}

/**
 * What outside content a chat turn's input carries besides the user's own
 * words (saved documents, attached files, pasted text), or null when none.
 * Such a turn can't change what Flow remembers without asking the user.
 */
export function describeUntrustedChatInput(
  input: ChatMessageInput,
  pastedTexts: ChatToolSessionContext['pastedTexts'],
): string | null {
  const sources: string[] = [];
  if (input.documents?.length) sources.push('documents');
  if (input.parts?.some((part) => part.type === 'file')) sources.push('attached files');
  if (pastedTexts?.length) sources.push('pasted text');
  return sources.length > 0 ? sources.join(', ') : null;
}

export function buildChatToolSessionContext(
  input: ChatMessageInput,
  conversationScope: ConversationScopeMemory,
  pastedTexts: ChatToolSessionContext['pastedTexts'],
  userMessage?: string,
): ChatToolSessionContext {
  return {
    meetingId: input.meetingId,
    scheduleId: input.scheduleId,
    posthogProjectId: conversationScope.posthog?.projectId,
    pastedTexts,
    userMessage,
  };
}
