import type { UserContext } from './chat.types';
import { checkGmailConnection, createNotConnectedResponse } from './chat-connections';
import { createId } from '@paralleldrive/cuid2';
import {
  type PendingCreateEmail,
  PENDING_ACTION_KEY_PREFIX,
  PENDING_ACTION_TTL_SECONDS,
  parseCodingAgentProvider,
  type PendingCreateNotionPage,
  type PendingUpdateNotionPage,
  type PendingConnectorToolCall,
} from './pending-action.types';
import { buildSignedInternalHeaders } from '../common/utils/internal-context';
import { implementationWorkTitle } from './implementation-prepare';
import {
  type ConnectorToolDescriptor,
  type ConnectorWriteContext,
  buildToolErrorEnvelope,
} from '../common';
import { toMeetingViewerContext } from './chat-read-tools';
import { sanitizeUnknownForPrompt } from './chat-sanitize';
import type { ChatService } from './chat.service';

/**
 * Prepare steps for email, implementation, Notion and connector
 * (Linear) writes: each stores a pending action and returns the preview the
 * user confirms. Split out of ChatService.
 */

/** A connector write preview with its arguments, or null for any other result. */
export function connectorPreviewRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return record.type === 'connector_action_preview' && 'arguments' in record ? record : null;
}

export async function executePrepareCreateEmail(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const connectionStatus = await checkGmailConnection(svc, userContext.userId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('email_preview', 'GMAIL');
  }

  const rawTo = args.to;
  const to = Array.isArray(rawTo)
    ? (rawTo as string[]).map((e) => String(e).trim()).filter(Boolean)
    : [];
  if (to.length === 0) {
    return {
      type: 'email_preview',
      error: 'At least one recipient (to) is required',
    };
  }

  const subject = String(args.subject ?? '').trim();
  if (!subject) {
    return {
      type: 'email_preview',
      error: 'Subject is required',
    };
  }

  const body = String(args.body ?? '').trim();
  if (!body) {
    return {
      type: 'email_preview',
      error: 'Body is required',
    };
  }

  const rawCc = args.cc;
  const cc = Array.isArray(rawCc)
    ? (rawCc as string[]).map((e) => String(e).trim()).filter(Boolean)
    : undefined;
  const rawBcc = args.bcc;
  const bcc = Array.isArray(rawBcc)
    ? (rawBcc as string[]).map((e) => String(e).trim()).filter(Boolean)
    : undefined;

  const pendingId = createId();
  const payload: PendingCreateEmail['payload'] = {
    to,
    subject,
    body,
    cc: cc?.length ? cc : undefined,
    bcc: bcc?.length ? bcc : undefined,
  };

  const pending: PendingCreateEmail = {
    action: 'create_email',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };

  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  return {
    type: 'email_preview',
    pendingId,
    email: {
      to: payload.to,
      subject: payload.subject,
      body: payload.body,
      cc: payload.cc,
      bcc: payload.bcc,
    },
    requiresConfirmation: true,
  };
}

// --- Kept until implement works without a task ---
// The desktop implementation strip and gateway /api/implementations still
// need a task id, so prepareImplementTask looks up or creates a Collabute
// task through the gateway's internal external-tasks endpoints.

const GATEWAY_TASK_TIMEOUT_MS = 10_000;

type GatewayTask = { id: string; externalKey?: string; title?: string; providerType?: string };

/** Signed internal headers for the gateway's /internal/external-tasks calls, or null when unset. */
export function buildGatewayTaskHeaders(context: UserContext): Record<string, string> | null {
  const key = process.env.INTERNAL_SERVICE_KEY;
  if (!key) return null;
  return {
    'Content-Type': 'application/json',
    'x-internal-key': key,
    ...(context.userEmail ? { 'x-user-email': context.userEmail } : {}),
    ...buildSignedInternalHeaders(context, key),
  };
}

function gatewayTaskBaseUrl(): string | null {
  const url = process.env.API_GATEWAY_URL?.trim();
  return url ? url.replace(/\/+$/, '') : null;
}

function readGatewayTask(data: unknown): GatewayTask | null {
  const task = (data as { task?: Partial<GatewayTask> } | null)?.task;
  if (!task || typeof task.id !== 'string' || !task.id) return null;
  return {
    id: task.id,
    externalKey: typeof task.externalKey === 'string' ? task.externalKey : undefined,
    title: typeof task.title === 'string' ? task.title : undefined,
    providerType: typeof task.providerType === 'string' ? task.providerType : undefined,
  };
}

/**
 * Resolve a task identifier (ENG-123 or an internal id) through the gateway,
 * scoped to the caller's organization. Null when it is not found.
 */
export async function resolveTaskId(
  svc: ChatService,
  userContext: UserContext,
  taskIdentifier: string,
): Promise<{ taskId: string; taskKey?: string; title?: string } | null> {
  const trimmed = taskIdentifier.trim();
  if (!trimmed) return null;

  const baseUrl = gatewayTaskBaseUrl();
  const headers = buildGatewayTaskHeaders(userContext);
  if (!baseUrl || !headers) {
    svc.logger.error(
      'Implement task lookup skipped: API_GATEWAY_URL or INTERNAL_SERVICE_KEY unset',
    );
    return null;
  }

  try {
    const res = await fetch(`${baseUrl}/internal/external-tasks/${encodeURIComponent(trimmed)}`, {
      headers,
      signal: AbortSignal.timeout(GATEWAY_TASK_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status !== 404) {
        svc.logger.error(`Implement task lookup error: ${res.status}`);
      }
      return null;
    }
    const task = readGatewayTask(await res.json());
    return task ? { taskId: task.id, taskKey: task.externalKey, title: task.title } : null;
  } catch (lookupError) {
    svc.logger.error(`Implement task lookup failed: ${lookupError}`);
    return null;
  }
}

export async function executePrepareImplementTask(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  defaultTaskIdentifier?: string,
): Promise<Record<string, unknown>> {
  const taskIdentifier = String(
    args.taskIdentifier ?? args.taskId ?? defaultTaskIdentifier ?? '',
  ).trim();

  let resolved: { taskId: string; taskKey?: string } | null = null;
  let title: string | undefined;

  if (taskIdentifier) {
    const found = await svc.resolveTaskId(userContext, taskIdentifier);
    if (!found) {
      return {
        type: 'implementation_preview',
        error: `Task "${taskIdentifier}" not found`,
        requiresConfirmation: true,
      };
    }
    resolved = { taskId: found.taskId, taskKey: found.taskKey };
    title = found.title;
  } else {
    const workTitle = implementationWorkTitle(args);
    if (!workTitle) {
      return {
        type: 'implementation_preview',
        error: 'Describe the work to implement.',
        requiresConfirmation: true,
      };
    }
    const created = await createTaskForImplementation(
      svc,
      userContext,
      workTitle,
      typeof args.prompt === 'string' ? args.prompt.trim() : undefined,
    );
    if ('error' in created) {
      return {
        type: 'implementation_preview',
        error: created.error,
        requiresConfirmation: true,
      };
    }
    resolved = created;
    title = workTitle;
  }

  const rawRepo = typeof args.repo === 'string' ? args.repo.trim() : '';
  const suggestedRepo = /^[^/\s]+\/[^/\s]+$/.test(rawRepo) ? rawRepo : undefined;
  const suggestedProvider = parseCodingAgentProvider(args.provider);
  const suggestedBranch =
    typeof args.branch === 'string' && args.branch.trim() ? args.branch.trim() : undefined;

  const pendingId = createId();
  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      {
        action: 'implement',
        userId: userContext.userId,
        organizationId: userContext.organizationId,
        createdAt: new Date().toISOString(),
        payload: {
          taskId: resolved.taskId,
          taskKey: resolved.taskKey,
          title,
          suggestedRepo,
          suggestedProvider,
          suggestedBranch,
        },
      },
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  return {
    type: 'implementation_preview',
    pendingId,
    confirmationState: 'pending',
    taskId: resolved.taskId,
    taskKey: resolved.taskKey,
    title,
    suggestedRepo,
    suggestedProvider,
    suggestedBranch,
    requiresConfirmation: true,
  };
}

export async function createTaskForImplementation(
  svc: ChatService,
  userContext: UserContext,
  title: string,
  description?: string,
): Promise<{ taskId: string; taskKey?: string } | { error: string }> {
  const baseUrl = gatewayTaskBaseUrl();
  const headers = buildGatewayTaskHeaders(userContext);
  if (!baseUrl || !headers) {
    return { error: 'Task creation is not available' };
  }

  try {
    const res = await fetch(`${baseUrl}/internal/external-tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title, description: description || undefined }),
      signal: AbortSignal.timeout(GATEWAY_TASK_TIMEOUT_MS),
    });
    if (!res.ok) {
      const errText = await res.text();
      svc.logger.error(`Implement task create error: ${res.status} ${errText}`);
      return { error: 'Failed to create a task for this implementation' };
    }
    const task = readGatewayTask(await res.json());
    if (!task) {
      return { error: 'Failed to create a task for this implementation' };
    }
    return { taskId: task.id, taskKey: task.externalKey };
  } catch (createError) {
    svc.logger.error(`Implement task create failed: ${createError}`);
    return { error: 'Failed to create a task for this implementation' };
  }
}

export async function executePrepareCreateNotionPage(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parentPageId = String(args.parentPageId ?? '').trim() || undefined;
  const parentDataSourceId = String(args.parentDataSourceId ?? '').trim() || undefined;
  const parentName = String(args.parentName ?? '').trim() || undefined;
  const title = String(args.title ?? '').trim();
  const markdown = typeof args.markdown === 'string' ? args.markdown : undefined;
  const properties =
    args.properties && typeof args.properties === 'object' && !Array.isArray(args.properties)
      ? (args.properties as Record<string, unknown>)
      : undefined;

  if (!title) {
    return { type: 'notion_page_preview', error: 'Title is required' };
  }
  if (Boolean(parentPageId) === Boolean(parentDataSourceId)) {
    return {
      type: 'notion_page_preview',
      error: 'Provide exactly one of parentPageId or parentDataSourceId',
    };
  }

  const connection = await svc.mcpToolBridge.getNotionStatus(userContext.userId);
  if (!connection.isConnected) {
    return createNotionNotConnectedResponse();
  }

  const pendingId = createId();
  const payload: PendingCreateNotionPage['payload'] = {
    parent: {
      kind: parentPageId ? 'page' : 'data_source',
      id: (parentPageId ?? parentDataSourceId)!,
      name: parentName,
    },
    title,
    markdown,
    properties,
  };

  const pending: PendingCreateNotionPage = {
    action: 'create_notion_page',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };

  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  return {
    type: 'notion_page_preview',
    action: 'create',
    pendingId,
    page: payload,
    requiresConfirmation: true,
  };
}

export async function executePrepareUpdateNotionPage(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const pageId = String(args.pageId ?? '').trim();
  const pageTitle = String(args.pageTitle ?? '').trim() || undefined;
  const pageUrl = String(args.pageUrl ?? '').trim() || undefined;
  const mode = args.mode === 'properties' ? 'properties' : 'append';
  const markdown = typeof args.markdown === 'string' ? args.markdown : undefined;
  const properties =
    args.properties && typeof args.properties === 'object' && !Array.isArray(args.properties)
      ? (args.properties as Record<string, unknown>)
      : undefined;
  const archived = typeof args.archived === 'boolean' ? args.archived : undefined;

  const hasProperties = Boolean(properties && Object.keys(properties).length > 0);

  if (!pageId) {
    return { type: 'notion_page_preview', error: 'Page ID is required' };
  }
  if (mode === 'append' && !markdown?.trim()) {
    return { type: 'notion_page_preview', error: 'Markdown content is required to append' };
  }
  // An empty properties object would deterministically fail the gateway's
  // schema on confirm, so reject it at prepare time.
  if (mode === 'properties' && !hasProperties && archived === undefined) {
    return {
      type: 'notion_page_preview',
      error: 'Provide at least one property and/or archived to update',
    };
  }

  const connection = await svc.mcpToolBridge.getNotionStatus(userContext.userId);
  if (!connection.isConnected) {
    return createNotionNotConnectedResponse();
  }

  const pendingId = createId();
  const payload: PendingUpdateNotionPage['payload'] = {
    pageId,
    pageTitle,
    pageUrl,
    mode,
    markdown: mode === 'append' ? markdown : undefined,
    properties: mode === 'properties' && hasProperties ? properties : undefined,
    archived: mode === 'properties' ? archived : undefined,
  };

  const pending: PendingUpdateNotionPage = {
    action: 'update_notion_page',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };

  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  return {
    type: 'notion_page_preview',
    action: mode === 'append' ? 'append' : 'update_properties',
    pendingId,
    page: payload,
    requiresConfirmation: true,
  };
}

/**
 * Executes a confirmed Notion write via the MCP bridge and unwraps the
 * MCP result envelope into the flat page payload ({pageId, url, title}).
 * All bridge-level failures are normalized into { error } — the confirm
 * dispatch clobbers result.type, so failures signaled only via `type`
 * (connect_prompt / tool_error) would otherwise render as success.
 */
export async function executeNotionWrite(
  svc: ChatService,
  userContext: UserContext,
  toolName: 'notion.create_page' | 'notion.append_to_page' | 'notion.update_page_properties',
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await svc.mcpToolBridge.callNotionTool(userContext, toolName, args);
  if (!result || typeof result !== 'object') {
    return { error: 'Notion returned an unexpected response' };
  }

  const record = result as Record<string, unknown>;
  if (record.type === 'connect_prompt') {
    return {
      error: 'Notion is not connected. Connect Notion in Settings and try again.',
      notConnected: true,
      integrationType: 'notion',
    };
  }
  if (record.type === 'tool_error') {
    return {
      error:
        typeof record.message === 'string' ? record.message : 'Notion rejected the write action',
    };
  }

  const data =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : record;
  if (record.isError === true) {
    return {
      error: typeof data.message === 'string' ? data.message : 'Notion rejected the write action',
    };
  }
  return data;
}

export function createNotionNotConnectedResponse(): Record<string, unknown> {
  return {
    type: 'connect_prompt',
    notConnected: true,
    integrationType: 'notion',
    integrationName: 'Notion',
    reason: 'not_connected',
    requiredAction: 'connect',
    scope: 'notion:read',
    message: "I can help with that, but Notion isn't connected yet. Connect it and I'll continue.",
  };
}

/**
 * Stores a connector write (e.g. `linear.create_issue`) as a pending action
 * and returns a preview. Nothing reaches the connector until the user
 * confirms; confirmAction then runs it with the provider's write scope.
 */
export async function executePrepareConnectorToolCall(
  svc: ChatService,
  userContext: UserContext,
  descriptor: ConnectorToolDescriptor,
  args: Record<string, unknown>,
  context: ConnectorWriteContext = {},
): Promise<Record<string, unknown>> {
  const pendingId = createId();
  const linkedAction = await resolveHandedOffMeetingAction(
    svc,
    userContext,
    context.meetingActionId,
  );
  const payload: PendingConnectorToolCall['payload'] = {
    mcpName: descriptor.mcpName,
    toolName: descriptor.toolName,
    providerId: descriptor.providerId,
    providerName: descriptor.providerName,
    arguments: args,
    ...(linkedAction ? { meetingActionId: linkedAction.id } : {}),
  };
  const pending: PendingConnectorToolCall = {
    action: 'connector_tool_call',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };

  // Without a stored action the pendingId could never be confirmed, so fail
  // the prepare instead of showing a preview that goes nowhere.
  const saveFailed = (): Record<string, unknown> =>
    buildToolErrorEnvelope({
      integrationType: descriptor.providerId,
      integrationName: descriptor.providerName,
      toolName: descriptor.toolName,
      message: "I couldn't save the action, try again.",
    });
  if (!svc.redis.isAvailable()) {
    return saveFailed();
  }
  try {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  } catch (error) {
    svc.logger.warn(
      `Could not store pending ${descriptor.mcpName} action: ${error instanceof Error ? error.message : String(error)}`,
    );
    return saveFailed();
  }

  return {
    type: 'connector_action_preview',
    pendingId,
    provider: descriptor.providerId,
    providerName: descriptor.providerName,
    toolName: descriptor.mcpName,
    title: descriptor.description.split('\n')[0].slice(0, 200),
    arguments: args,
    // Outside arguments: Flow's own link, never sent to the provider.
    ...(linkedAction ? { linkedActionItem: linkedAction } : {}),
    requiresConfirmation: true,
  };
}

/**
 * The meeting action item a create may file: only one this user handed to
 * Flow, with its title from that handoff. An id the model passed without a
 * handoff behind it is dropped.
 */
export async function resolveHandedOffMeetingAction(
  svc: ChatService,
  userContext: UserContext,
  meetingActionId: string | undefined,
): Promise<{ id: string; title: string } | null> {
  if (!meetingActionId) return null;
  const handoff = await svc.actionDispatcher.findFlowTaskHandoff(
    toMeetingViewerContext(userContext),
    meetingActionId,
  );
  if (!handoff) {
    svc.logger.warn(
      `Dropping meeting action item ${meetingActionId}: it was not handed to Flow by this user`,
    );
    return null;
  }
  return { id: handoff.actionId, title: handoff.title };
}

/**
 * The issue Flow filed for a meeting action item: mark the item done, so
 * the meeting doesn't offer to file it again. The write already happened,
 * so a failure here is only logged.
 */
export async function markMeetingActionFiled(
  svc: ChatService,
  userContext: UserContext,
  meetingActionId: string,
  connectorResult: unknown,
): Promise<void> {
  try {
    const marked = await svc.actionDispatcher.markTaskFiledThroughFlow(
      toMeetingViewerContext(userContext),
      meetingActionId,
      connectorResult,
    );
    if (!marked) {
      svc.logger.warn(`No open meeting action item ${meetingActionId} to mark as filed`);
    }
  } catch (error) {
    svc.logger.warn(
      `Could not mark meeting action item ${meetingActionId} as filed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** What the model sees of a connector preview: its arguments sanitized like any tool result. */
export function sanitizeConnectorPreviewArgumentsForModel(
  svc: ChatService,
  output: unknown,
): unknown {
  const record = connectorPreviewRecord(output);
  if (!record) return output ?? null;
  return { ...record, arguments: sanitizeUnknownForPrompt(svc, record.arguments) };
}
