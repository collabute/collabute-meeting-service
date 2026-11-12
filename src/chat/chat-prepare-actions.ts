import type { UserContext } from './chat.types';
import {
  checkGmailConnection,
  createNotConnectedResponse,
  checkSlackConnection,
  createSlackUnavailableResponse,
} from './chat-connections';
import { createId } from '@paralleldrive/cuid2';
import {
  type PendingCreateEmail,
  PENDING_ACTION_KEY_PREFIX,
  PENDING_ACTION_TTL_SECONDS,
  parseCodingAgentProvider,
  type PendingSendSlackMessage,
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
 * Prepare steps for email, implementation, Slack, Notion and connector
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
// task through the task service, exactly as before.
export function buildTaskServiceHeaders(context: {
  organizationId: string;
  permissions?: string[];
  role?: string;
  userId: string;
}): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...buildSignedInternalHeaders(context, process.env.INTERNAL_SERVICE_KEY),
  };
}

/**
 * Resolve task identifier (ENG-123 or internal id) to internal task id
 */
export async function resolveTaskId(
  svc: ChatService,
  userContext: UserContext,
  taskIdentifier: string,
): Promise<{ taskId: string; taskKey?: string } | null> {
  const taskServiceUrl = process.env.TASK_SERVICE_URL;
  if (!taskServiceUrl) return null;

  const trimmed = taskIdentifier.trim();
  if (!trimmed) return null;

  const isLikelyInternalId = /^[a-z0-9]{20,}$/i.test(trimmed) || /^[0-9a-f-]{36}$/i.test(trimmed);
  if (isLikelyInternalId) {
    try {
      const res = await fetch(`${taskServiceUrl}/external-tasks/${encodeURIComponent(trimmed)}`, {
        headers: svc.buildTaskServiceHeaders(userContext),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          task?: { id: string; externalKey?: string };
        };
        if (data.task) {
          return { taskId: data.task.id, taskKey: data.task.externalKey };
        }
      }
    } catch {
      // Ignore lookup failures and fall through to null.
    }
    return null;
  }

  try {
    const params = new URLSearchParams({ providerType: 'COLLABUTE', limit: '50' });
    const res = await fetch(`${taskServiceUrl}/external-tasks?${params}`, {
      headers: svc.buildTaskServiceHeaders(userContext),
    });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      tasks: Array<{ id: string; externalKey?: string }>;
    };
    const upper = trimmed.toUpperCase();
    const task = data.tasks?.find(
      (t) => t.externalKey?.toUpperCase() === upper || t.id === trimmed,
    );
    return task ? { taskId: task.id, taskKey: task.externalKey } : null;
  } catch {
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
    resolved = await svc.resolveTaskId(userContext, taskIdentifier);
    if (!resolved) {
      return {
        type: 'implementation_preview',
        error: `Task "${taskIdentifier}" not found`,
        requiresConfirmation: true,
      };
    }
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

  const taskServiceUrl = process.env.TASK_SERVICE_URL;
  if (taskServiceUrl && !title) {
    try {
      const taskRes = await fetch(
        `${taskServiceUrl}/external-tasks/${encodeURIComponent(resolved.taskId)}`,
        { headers: svc.buildTaskServiceHeaders(userContext) },
      );
      if (taskRes.ok) {
        const taskData = (await taskRes.json()) as {
          task?: { title?: string };
        };
        title = taskData.task?.title;
      }
    } catch {
      // Title is optional; the strip still works with taskId/key.
    }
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
  const taskServiceUrl = process.env.TASK_SERVICE_URL;
  if (!taskServiceUrl) {
    return { error: 'Task service not available' };
  }

  try {
    const res = await fetch(`${taskServiceUrl}/external-tasks`, {
      method: 'POST',
      headers: svc.buildTaskServiceHeaders(userContext),
      body: JSON.stringify({
        providerType: 'COLLABUTE',
        title,
        description: description || undefined,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      svc.logger.error(`Implement task create error: ${res.status} ${errText}`);
      return { error: 'Failed to create a task for this implementation' };
    }
    const data = (await res.json()) as {
      task?: { id?: string; externalKey?: string };
    };
    const taskId = data.task?.id;
    if (!taskId) {
      return { error: 'Failed to create a task for this implementation' };
    }
    return { taskId, taskKey: data.task?.externalKey };
  } catch (createError) {
    svc.logger.error(`Implement task create failed: ${createError}`);
    return { error: 'Failed to create a task for this implementation' };
  }
}

export async function executePrepareSendSlackMessage(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const channelId = String(args.channelId ?? '').trim();
  const text = String(args.text ?? '').trim();
  const threadTs = String(args.threadTs ?? '').trim() || undefined;

  if (!channelId || !text) {
    return {
      type: 'slack_message_preview',
      error: 'Channel ID and message text are required',
    };
  }

  const connectionStatus = await checkSlackConnection(svc, userContext.organizationId);
  const unavailable = createSlackUnavailableResponse(
    svc,
    {
      type: 'slack_message_preview',
      channelId,
      message: null,
    },
    connectionStatus,
  );
  if (unavailable) {
    return unavailable;
  }

  const pendingId = createId();
  const payload: PendingSendSlackMessage['payload'] = {
    channelId,
    text,
    threadTs,
  };

  const pending: PendingSendSlackMessage = {
    action: 'send_slack_message',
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
    type: 'slack_message_preview',
    action: 'send',
    pendingId,
    message: payload,
    requiresConfirmation: true,
  };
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

// ============================================================================
// Slack Tool Execution Methods
// ============================================================================

/**
 * Execute Slack send message tool
 */
export async function executeSlackSendMessageTool(
  svc: ChatService,
  userContext: UserContext,
  channelId: string,
  text: string,
  threadTs?: string,
) {
  const connectionStatus = await checkSlackConnection(svc, userContext.organizationId);
  const unavailable = createSlackUnavailableResponse(
    svc,
    {
      type: 'slack_send_message',
      success: false,
      channelId,
    },
    connectionStatus,
  );
  if (unavailable) {
    return unavailable;
  }

  try {
    const result = await svc.communicationService.sendMessage(
      { organizationId: userContext.organizationId },
      channelId,
      text,
      threadTs,
    );

    if (result.error || !result.success) {
      return {
        type: 'slack_send_message',
        success: false,
        error: result.error ?? 'Failed to send message',
      };
    }

    return {
      type: 'slack_send_message',
      success: true,
      channelId,
      messageTs: result.messageTs,
      message: 'Message sent successfully',
    };
  } catch (error) {
    svc.logger.error(`Slack send message tool error: ${error}`);
    return {
      type: 'slack_send_message',
      success: false,
      error: 'Failed to send Slack message. Slack may not be connected.',
    };
  }
}
