import type { ToolCallData } from './tool-call.types';
import { BROWSER_TOOL_NAME_SET, redactBrowserTracePayload } from './client-tools';
import { MAC_TOOL_NAME_SET } from './client-tools/mac-control';
import { redactMacTracePayload } from './mac-control-tools';
import {
  type PendingIngestCompanyBrain,
  type PendingCorrectCompanyBrain,
  type PendingRemoveCompanyBrain,
  PENDING_ACTION_KEY_PREFIX,
  PENDING_ACTION_TTL_SECONDS,
} from './pending-action.types';
import type { UserContext } from './chat.types';
import { createId } from '@paralleldrive/cuid2';
import type { ChatService } from './chat.service';
import type { ChatToolSessionContext } from './chat-service.types';

/**
 * Company-brain tool support: prepare (ingest, correct, remove) previews that
 * wait for confirmAction, read fallbacks, and redaction of source content in
 * traces. Split out of ChatService.
 */

export const COMPANY_BRAIN_TOOL_NAMES = new Set<string>([
  'searchCompanyBrain',
  'getCompanyBrainSource',
  'listCompanyBrainImports',
  'getCompanyBrainIngestionStatus',
  'prepareCompanyBrainIngestion',
  'prepareCompanyBrainCorrection',
  'prepareCompanyBrainRemoval',
]);

/**
 * Company-brain reads are context, not the answer: a slow or failed lookup
 * is returned as an empty result the model can work around, without an
 * `error` field, so the step and run are not marked as failed.
 */
export function companyBrainReadUnavailable(
  svc: ChatService,
  type: string,
  error: unknown,
  empty: Record<string, unknown>,
): Record<string, unknown> {
  svc.logger.warn(
    `[Chat] Company brain read unavailable (${type}): ${error instanceof Error ? error.message : String(error)}`,
  );
  return {
    type,
    ...empty,
    unavailable: true,
    message: 'The company brain did not respond in time. Continue with the other context you have.',
  };
}

export function redactCompanyBrainTracePayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactCompanyBrainTracePayload(item));
  }
  if (!value || typeof value !== 'object') return value;

  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string' && ['content', 'excerpt', 'preview', 'query'].includes(key)) {
      redacted[key] = `[redacted ${item.length} characters]`;
    } else {
      redacted[key] = redactCompanyBrainTracePayload(item);
    }
  }
  return redacted;
}

/**
 * The turn's tool calls as they go to traces (PostHog): company-brain text,
 * browser page content, and what was typed, pasted, scripted or read on the
 * user's Mac are redacted, in arguments and results.
 */
export function redactCompanyBrainToolCalls(toolCalls: ToolCallData[]): ToolCallData[] {
  return toolCalls.map((toolCall) =>
    COMPANY_BRAIN_TOOL_NAMES.has(toolCall.toolName)
      ? {
          ...toolCall,
          arguments: redactCompanyBrainTracePayload(toolCall.arguments) as Record<string, unknown>,
          result: redactCompanyBrainTracePayload(toolCall.result) as Record<string, unknown>,
        }
      : BROWSER_TOOL_NAME_SET.has(toolCall.toolName)
        ? {
            ...toolCall,
            arguments: redactBrowserTracePayload(toolCall.arguments) as Record<string, unknown>,
            result: redactBrowserTracePayload(toolCall.result) as Record<string, unknown>,
          }
        : MAC_TOOL_NAME_SET.has(toolCall.toolName)
          ? {
              ...toolCall,
              arguments: redactMacTracePayload(toolCall.arguments) as Record<string, unknown>,
              result: redactMacTracePayload(toolCall.result) as Record<string, unknown>,
            }
          : toolCall,
  );
}

export function resolveCompanyBrainContent(
  args: Record<string, unknown>,
  sessionContext?: ChatToolSessionContext,
): { content?: string; sourcePartIndex?: number; sourceLabel?: string; error?: string } {
  if (typeof args.sourcePartIndex === 'number') {
    const source = sessionContext?.pastedTexts?.find((item) => item.index === args.sourcePartIndex);
    if (!source) {
      return {
        error: `Pasted-text source ${args.sourcePartIndex} is unavailable in this request.`,
      };
    }
    return {
      content: source.text,
      sourcePartIndex: source.index,
      sourceLabel: source.label,
    };
  }

  const content = typeof args.content === 'string' ? args.content : '';
  if (!content.trim()) {
    return {
      error:
        'Source content is required. Use sourcePartIndex for a pasted-text card or provide content.',
    };
  }
  return { content };
}

export async function savePendingCompanyBrainAction(
  svc: ChatService,
  pendingId: string,
  pending: PendingIngestCompanyBrain | PendingCorrectCompanyBrain | PendingRemoveCompanyBrain,
): Promise<boolean> {
  if (!svc.redis.isAvailable()) return false;
  await svc.redis.setJSON(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
    pending,
    PENDING_ACTION_TTL_SECONDS,
  );
  return true;
}

export async function executePrepareCompanyBrainIngestion(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  sessionContext?: ChatToolSessionContext,
): Promise<Record<string, unknown>> {
  const resolved = resolveCompanyBrainContent(args, sessionContext);
  if (!resolved.content) {
    return { type: 'company_brain_preview', error: resolved.error };
  }

  const title = String(args.title ?? resolved.sourceLabel ?? '').trim();
  if (!title) {
    return { type: 'company_brain_preview', error: 'A source title is required.' };
  }

  const sourceType = ['meeting_transcript', 'document', 'notes', 'pasted_text'].includes(
    String(args.sourceType),
  )
    ? (String(args.sourceType) as PendingIngestCompanyBrain['payload']['sourceType'])
    : 'pasted_text';
  const pendingId = createId();
  const pending: PendingIngestCompanyBrain = {
    action: 'ingest_company_brain',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: {
      title: title.slice(0, 300),
      content: resolved.content,
      sourceType,
      sourceRef:
        typeof args.sourceRef === 'string' ? args.sourceRef.trim().slice(0, 1000) : undefined,
      meetingId:
        (typeof args.meetingId === 'string' && args.meetingId.trim()) ||
        sessionContext?.meetingId ||
        undefined,
      tags: Array.isArray(args.tags)
        ? args.tags
            .map(String)
            .map((tag) => tag.trim())
            .filter(Boolean)
            .slice(0, 20)
        : undefined,
      idempotencyKey:
        typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : undefined,
    },
  };
  if (!(await savePendingCompanyBrainAction(svc, pendingId, pending))) {
    return {
      type: 'company_brain_preview',
      error: 'Confirmation service is unavailable. Nothing was stored.',
    };
  }

  return {
    type: 'company_brain_preview',
    action: 'ingest',
    pendingId,
    source: {
      title: pending.payload.title,
      sourceType: pending.payload.sourceType,
      sourceRef: pending.payload.sourceRef,
      meetingId: pending.payload.meetingId,
      tags: pending.payload.tags ?? [],
      characterCount: pending.payload.content.length,
      wordCount: pending.payload.content.trim().split(/\s+/).length,
      preview: pending.payload.content.replace(/\s+/g, ' ').slice(0, 280),
    },
    requiresConfirmation: true,
  };
}

export async function executePrepareCompanyBrainCorrection(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  sessionContext?: ChatToolSessionContext,
): Promise<Record<string, unknown>> {
  const sourceId = String(args.sourceId ?? '').trim();
  if (!sourceId) {
    return { type: 'company_brain_preview', error: 'sourceId is required.' };
  }
  const resolved = resolveCompanyBrainContent(args, sessionContext);
  if (!resolved.content) {
    return { type: 'company_brain_preview', error: resolved.error };
  }

  const current = await svc.gatewayMemory
    .getCompanyBrainSource({
      organizationId: userContext.organizationId,
      sourceId,
      offset: 0,
      limit: 1,
    })
    .catch(() => null);
  if (!current || current.status !== 'ready') {
    return { type: 'company_brain_preview', error: 'Company brain source was not found.' };
  }

  const pendingId = createId();
  const pending: PendingCorrectCompanyBrain = {
    action: 'correct_company_brain',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: {
      sourceId,
      currentTitle: current.title,
      title:
        typeof args.title === 'string' && args.title.trim()
          ? args.title.trim().slice(0, 300)
          : current.title,
      content: resolved.content,
      sourceType: current.sourceType,
      sourceRef: current.sourceRef,
      meetingId: current.meetingId,
      tags: Array.isArray(args.tags)
        ? args.tags
            .map(String)
            .map((tag) => tag.trim())
            .filter(Boolean)
            .slice(0, 20)
        : current.tags,
    },
  };
  if (!(await savePendingCompanyBrainAction(svc, pendingId, pending))) {
    return {
      type: 'company_brain_preview',
      error: 'Confirmation service is unavailable. Nothing was changed.',
    };
  }

  return {
    type: 'company_brain_preview',
    action: 'correct',
    pendingId,
    current: {
      sourceId,
      title: current.title,
      version: current.version,
      characterCount: current.characterCount,
    },
    proposed: {
      title: pending.payload.title,
      characterCount: pending.payload.content.length,
      nextVersion: current.version + 1,
      preview: pending.payload.content.replace(/\s+/g, ' ').slice(0, 280),
    },
    requiresConfirmation: true,
  };
}

export async function executePrepareCompanyBrainRemoval(
  svc: ChatService,
  userContext: UserContext,
  sourceIdValue: string,
): Promise<Record<string, unknown>> {
  const sourceId = sourceIdValue.trim();
  if (!sourceId) {
    return { type: 'company_brain_preview', error: 'sourceId is required.' };
  }
  const source = await svc.gatewayMemory
    .getCompanyBrainSource({
      organizationId: userContext.organizationId,
      sourceId,
      offset: 0,
      limit: 1,
    })
    .catch(() => null);
  if (!source || source.status !== 'ready') {
    return { type: 'company_brain_preview', error: 'Company brain source was not found.' };
  }

  const pendingId = createId();
  const pending: PendingRemoveCompanyBrain = {
    action: 'remove_company_brain',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: {
      sourceId,
      title: source.title,
      characterCount: source.characterCount,
      chunkCount: source.chunkCount,
    },
  };
  if (!(await savePendingCompanyBrainAction(svc, pendingId, pending))) {
    return {
      type: 'company_brain_preview',
      error: 'Confirmation service is unavailable. Nothing was removed.',
    };
  }
  return {
    type: 'company_brain_preview',
    action: 'remove',
    pendingId,
    source: pending.payload,
    destructive: true,
    requiresConfirmation: true,
  };
}
