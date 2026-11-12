import {
  type InjectionCheckResult,
  checkForInjection,
  shouldBlockInjectionRouting,
} from './injection-guard';
import type { UserContext, AgentChannelContext } from './chat.types';
import { redactPii, redactPiiInUnknown } from './pii-redact';
import type { MemoryInjectionResponse } from '../common';
import type { AgentMemoryUserContext } from './agent-memory.types';
import type { ChatService } from './chat.service';

/**
 * Sanitizing and redacting text that crosses a trust boundary: untrusted
 * input before it reaches the prompt, model output before the user sees it,
 * and payloads before they are logged. Split out of ChatService.
 */

export function logInjectionDetection(
  svc: ChatService,
  result: InjectionCheckResult,
  source: string,
  userContext: UserContext,
  traceId: string,
): void {
  if (result.detectedPatterns.length === 0) {
    return;
  }

  svc.logger.warn(
    `[Chat] Potential prompt injection detected: source=${source}, confidence=${result.confidence.toFixed(2)}, patterns=${result.detectedPatterns.join('|')}`,
  );
  svc.analytics.captureCustomEvent({
    event: 'ai_injection_detected',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    traceId,
    properties: {
      source,
      confidence: result.confidence,
      detectedPatterns: result.detectedPatterns,
      blocked: !result.safe,
    },
  });
}

export function sanitizeUntrustedText(
  svc: ChatService,
  value: string,
  options?: {
    source?: string;
    userContext?: UserContext;
    traceId?: string;
    blockHighConfidence?: boolean;
    /** A chat message from a user: see InjectionCheckOptions.userMessage. */
    userMessage?: boolean;
  },
): string {
  if (!value) return '';

  const result = checkForInjection(value, { userMessage: options?.userMessage });
  if (result.detectedPatterns.length > 0 && options?.userContext && options.traceId) {
    logInjectionDetection(
      svc,
      result,
      options.source ?? 'untrusted_text',
      options.userContext,
      options.traceId,
    );
  }

  const cleaned = result.redactedText.trim();
  if (options?.blockHighConfidence !== false && shouldBlockInjectionRouting(result)) {
    return '[redacted suspicious content due to prompt-injection risk]';
  }
  const piiRedacted = redactPii(cleaned, { keepEmails: true }).redacted.trim();
  if (options?.blockHighConfidence !== false && result.confidence >= 0.7) {
    return piiRedacted && piiRedacted !== value.trim()
      ? piiRedacted
      : '[redacted suspicious content due to prompt-injection risk]';
  }

  return piiRedacted;
}

export function sanitizePublicOutput(value: string): string {
  if (!value) return '';

  return value
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, 'an internal configuration setting')
    .replace(
      /\b(?:collabute-)?(?:meeting|communication|task-management|task|gateway|inbox|calendar|(?:context-)?graph)-service\b/gi,
      'an internal Collabute service',
    )
    .replace(/\bservice-to-service\b/gi, 'internal')
    .replace(/\binternal service(?:s)?\b/gi, 'internal systems');
}

export function sanitizePublicUnknown<T>(svc: ChatService, value: T): T {
  if (typeof value === 'string') {
    return svc.sanitizePublicOutput(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePublicUnknown(svc, item)) as T;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(record).map(([key, entryValue]) => [
        key,
        sanitizePublicUnknown(svc, entryValue),
      ]),
    ) as T;
  }
  return value;
}

export function redactPiiForLogs<T>(value: T): T {
  return redactPiiInUnknown(value, { keepEmails: false });
}

export function sanitizeUnknownForPrompt<T>(
  svc: ChatService,
  value: T,
  options?: {
    source?: string;
    userContext?: UserContext;
    traceId?: string;
    blockHighConfidence?: boolean;
  },
): T {
  if (typeof value === 'string') {
    return svc.sanitizeUntrustedText(value, options) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknownForPrompt(svc, item, options)) as T;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(record).map(([key, entryValue]) => [
        key,
        sanitizeUnknownForPrompt(svc, entryValue, options),
      ]),
    ) as T;
  }
  return value;
}

export function redactChannelContextForTelemetry(
  channelContext?: AgentChannelContext,
): Record<string, unknown> | undefined {
  if (!channelContext) return undefined;
  return redactPiiInUnknown(channelContext, { keepEmails: false }) as Record<string, unknown>;
}

export function sanitizeMemoryInjectionResponse(
  svc: ChatService,
  memory: MemoryInjectionResponse,
  userContext: UserContext,
  traceId: string,
  source = 'gateway_memory',
): MemoryInjectionResponse {
  const sanitizedMemories = memory.memories.map((item) => ({
    ...item,
    content: svc.sanitizeUntrustedText(item.content, {
      source: `${source}_memory`,
      userContext,
      traceId,
    }),
  }));
  const sanitizeIndexField = (value: string): string =>
    svc.sanitizeUntrustedText(value, {
      source: `${source}_memory_index`,
      userContext,
      traceId,
    });
  const sanitizedUserContext = memory.userContext
    ? (sanitizeUnknownForPrompt(svc, memory.userContext, {
        source: `${source}_user_context`,
        userContext,
        traceId,
        blockHighConfidence: false,
      }) as AgentMemoryUserContext)
    : null;

  return {
    ...memory,
    systemPromptAddendum: svc.sanitizeUntrustedText(memory.systemPromptAddendum, {
      source,
      userContext,
      traceId,
    }),
    structuredContext: sanitizeUnknownForPrompt(svc, memory.structuredContext, {
      source: `${source}_structured_context`,
      userContext,
      traceId,
    }) as Record<string, unknown>,
    sources: memory.sources.map((item) =>
      svc.sanitizeUntrustedText(item, {
        source: `${source}_source`,
        userContext,
        traceId,
        blockHighConfidence: false,
      }),
    ),
    memories: sanitizedMemories,
    userContext: sanitizedUserContext,
    ...(memory.memoryIndex
      ? {
          memoryIndex: {
            ...memory.memoryIndex,
            entries: (memory.memoryIndex.entries ?? []).flatMap((entry) => {
              // memory_read(name) must find the memory: drop a name sanitizing changes.
              if (typeof entry?.name !== 'string') return [];
              const name = sanitizeIndexField(entry.name);
              if (!name || name !== entry.name) return [];
              return [
                {
                  name,
                  type: sanitizeIndexField(entry.type),
                  description: sanitizeIndexField(entry.description),
                },
              ];
            }),
            // Flow builds its own lines from the sanitized entries.
            text: '',
          },
        }
      : {}),
  };
}
