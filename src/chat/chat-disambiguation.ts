import type { DisambiguationSelection, UserContext } from './chat.types';
import {
  PENDING_DISAMBIGUATION_KEY_PREFIX,
  type PendingDisambiguation,
  type ConversationScopeMemory,
  type DisambiguationPromptResult,
  PENDING_DISAMBIGUATION_TTL_SECONDS,
  type DisambiguationOption,
} from './pending-disambiguation.types';
import { createId } from '@paralleldrive/cuid2';
import { checkVercelConnection } from './chat-connections';
import { executeListVercelProjectsTool } from './chat-vercel-tools';
import { safeString } from './chat-record-utils';
import type { OrganizationToolSettings } from './tool-authorization';
import type { ChatService } from './chat.service';
import type { RoutedMessagePlan, IntegrationMentionProvider } from './chat-service.types';

/**
 * Disambiguation and preflight before a turn runs: resolving a picked
 * option, asking which Vercel project or log type, and checking the PostHog
 * connection and project. Split out of ChatService.
 */

export const POSTHOG_PROJECT_SCOPED_TOOL_NAMES = new Set<string>([
  'posthogProjectStatus',
  'posthogListDashboards',
  'posthogGetDashboard',
  'posthogListInsights',
  'posthogGetInsight',
  'posthogAskAnalytics',
  'posthogValidateQuery',
  'posthogRunQuery',
  'posthogListErrors',
  'posthogGetError',
  'posthogWebAnalyticsDigest',
  'posthogLlmCostSummary',
]);

export function isDisambiguationEnabled(): boolean {
  const raw = (process.env.AI_DISAMBIGUATION_ENABLED ?? 'true').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export async function resolveDisambiguationSelectionInput(
  svc: ChatService,
  selection: DisambiguationSelection | undefined,
  userContext: UserContext,
  conversationId: string,
): Promise<{
  resolvedMessage?: string;
  errorEvent?: Record<string, unknown>;
  errorMessage: string;
}> {
  if (!selection) {
    return { errorMessage: '' };
  }
  if (!svc.redis.isAvailable()) {
    return {
      errorMessage:
        'Selection could not be applied because disambiguation state is unavailable. Please ask again.',
      errorEvent: {
        type: 'disambiguation_prompt',
        pendingId: selection.pendingId,
        scope: 'unknown',
        title: 'Selection unavailable',
        description: 'Disambiguation state is currently unavailable. Please retry your request.',
        required: true,
        options: [],
        expiresAt: new Date().toISOString(),
        conversationId,
        error: 'Selection state unavailable',
      },
    };
  }

  const raw = await svc.redis.get(`${PENDING_DISAMBIGUATION_KEY_PREFIX}${selection.pendingId}`);
  if (!raw) {
    return {
      errorMessage: 'That selection has expired. Please ask again and choose from a fresh list.',
      errorEvent: {
        type: 'disambiguation_prompt',
        pendingId: selection.pendingId,
        scope: 'unknown',
        title: 'Selection expired',
        description: 'This selection is no longer valid. Ask again to get a fresh option list.',
        required: true,
        options: [],
        expiresAt: new Date().toISOString(),
        conversationId,
        error: 'Selection expired',
      },
    };
  }

  let pending: PendingDisambiguation;
  try {
    pending = JSON.parse(raw) as PendingDisambiguation;
  } catch {
    return {
      errorMessage: 'That selection is invalid. Please ask again and choose from a fresh list.',
      errorEvent: {
        type: 'disambiguation_prompt',
        pendingId: selection.pendingId,
        scope: 'unknown',
        title: 'Selection invalid',
        description: 'Stored selection payload was invalid. Ask again to continue.',
        required: true,
        options: [],
        expiresAt: new Date().toISOString(),
        conversationId,
        error: 'Selection invalid',
      },
    };
  }

  if (
    pending.orgId !== userContext.organizationId ||
    pending.userId !== userContext.userId ||
    pending.conversationId !== conversationId
  ) {
    return {
      errorMessage:
        'This selection does not match your active conversation scope. Please ask again.',
      errorEvent: {
        type: 'disambiguation_prompt',
        pendingId: selection.pendingId,
        scope: pending.scope,
        title: 'Selection mismatch',
        description: 'This selection belongs to a different context.',
        required: true,
        options: [],
        expiresAt: pending.expiresAt,
        conversationId,
        error: 'Selection mismatch',
      },
    };
  }

  const option = pending.options.find((o) => o.id === selection.optionId);
  if (!option) {
    return {
      errorMessage: 'Invalid selection option. Please pick one of the listed options.',
      errorEvent: {
        type: 'disambiguation_prompt',
        pendingId: selection.pendingId,
        scope: pending.scope,
        title: 'Invalid option',
        description: 'Selected option was not in the original list.',
        required: true,
        options: pending.options,
        expiresAt: pending.expiresAt,
        conversationId,
        error: 'Invalid selection option',
      },
    };
  }

  await svc.redis.del(`${PENDING_DISAMBIGUATION_KEY_PREFIX}${selection.pendingId}`);

  if (pending.scope === 'vercel.project') {
    const currentScope = await svc.getConversationScopeMemory(conversationId);
    const nextScope = await svc.mergeAndSaveConversationScope(conversationId, currentScope, {
      vercel: {
        teamId: (option.metadata?.teamId as string | undefined) ?? currentScope.vercel?.teamId,
        projectId:
          (option.metadata?.projectId as string | undefined) ??
          option.id ??
          currentScope.vercel?.projectId,
        projectName:
          (option.metadata?.projectName as string | undefined) ??
          option.label ??
          currentScope.vercel?.projectName,
      },
    });
    return {
      resolvedMessage: `${pending.message}\n\nUse Vercel project "${nextScope.vercel?.projectName ?? option.label}" (projectId=${nextScope.vercel?.projectId ?? option.id}) for this request.`,
      errorMessage: '',
    };
  }

  if (pending.scope === 'vercel.logType') {
    const selectedLogType =
      ((option.metadata?.logType as string | undefined) ?? option.id) === 'build'
        ? 'build'
        : 'runtime';
    const currentScope = await svc.getConversationScopeMemory(conversationId);
    await svc.mergeAndSaveConversationScope(conversationId, currentScope, {
      vercel: { logType: selectedLogType },
    });
    return {
      resolvedMessage: `${pending.message}\n\nUse ${selectedLogType} logs for this request.`,
      errorMessage: '',
    };
  }

  if (pending.scope === 'posthog.project') {
    const currentScope = await svc.getConversationScopeMemory(conversationId);
    const nextScope = await svc.mergeAndSaveConversationScope(conversationId, currentScope, {
      posthog: {
        organizationId:
          (option.metadata?.organizationId as string | undefined) ??
          currentScope.posthog?.organizationId,
        organizationName:
          (option.metadata?.organizationName as string | undefined) ??
          currentScope.posthog?.organizationName,
        projectId:
          (option.metadata?.projectId as string | undefined) ??
          option.id ??
          currentScope.posthog?.projectId,
        projectName:
          (option.metadata?.projectName as string | undefined) ??
          option.label ??
          currentScope.posthog?.projectName,
      },
    });
    return {
      resolvedMessage: `${pending.message}\n\nUse PostHog project "${nextScope.posthog?.projectName ?? option.label}" (projectId=${nextScope.posthog?.projectId ?? option.id}) for this request.`,
      errorMessage: '',
    };
  }

  return { resolvedMessage: pending.message, errorMessage: '' };
}

export function isCrossEntityExplicit(message: string): boolean {
  return /\ball\s+projects\b|\bacross\s+all\b|\bevery\s+project\b|\ball\s+channels\b|\bevery\s+channel\b/i.test(
    message,
  );
}

export function isVercelQueryRequiringProjectScope(message: string): boolean {
  return /deployment|deployments|runtime|build\s+log|latest\s+deploy|status|billing|cost|spend|usage/i.test(
    message,
  );
}

export function isVercelLogsQuery(message: string): boolean {
  return /\blog\b|\blogs\b|runtime|build\s+log/i.test(message);
}

export function extractExplicitVercelLogType(message: string): 'runtime' | 'build' | null {
  if (/\bruntime\b|incident|5xx|500|prod(uction)?\s+error/i.test(message)) {
    return 'runtime';
  }
  if (/\bbuild\b|compile|build\s+fail|build\s+error/i.test(message)) {
    return 'build';
  }
  return null;
}

export async function maybeBuildVercelLogTypeDisambiguationPrompt(
  svc: ChatService,
  message: string,
  userContext: UserContext,
  conversationId: string,
  scopeMemory: ConversationScopeMemory,
): Promise<DisambiguationPromptResult | null> {
  if (!isVercelLogsQuery(message)) {
    return null;
  }
  if (scopeMemory.vercel?.logType) {
    return null;
  }
  if (extractExplicitVercelLogType(message)) {
    return null;
  }

  const pendingId = createId();
  const expiresAt = new Date(Date.now() + PENDING_DISAMBIGUATION_TTL_SECONDS * 1000).toISOString();
  const options: DisambiguationOption[] = [
    {
      id: 'runtime',
      label: 'Runtime logs',
      description: 'Live application execution logs and runtime incidents.',
      metadata: { logType: 'runtime' },
    },
    {
      id: 'build',
      label: 'Build logs',
      description: 'Deployment build output and compile/install failures.',
      metadata: { logType: 'build' },
    },
  ];

  const pendingPayload: PendingDisambiguation = {
    id: pendingId,
    status: 'pending',
    intent: 'vercel',
    scope: 'vercel.logType',
    orgId: userContext.organizationId,
    userId: userContext.userId,
    conversationId,
    message,
    options,
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  if (svc.redis.isAvailable()) {
    await svc.redis.set(
      `${PENDING_DISAMBIGUATION_KEY_PREFIX}${pendingId}`,
      JSON.stringify(pendingPayload),
      PENDING_DISAMBIGUATION_TTL_SECONDS,
    );
  }

  return {
    type: 'disambiguation_prompt',
    pendingId,
    scope: 'vercel.logType',
    title: 'Select log type',
    description: 'Choose the log type to continue.',
    options,
    required: true,
    expiresAt,
    conversationId,
    originTool: 'requestDisambiguation',
  };
}

export async function maybeBuildVercelProjectDisambiguationPrompt(
  svc: ChatService,
  message: string,
  userContext: UserContext,
  conversationId: string,
  scopeMemory: ConversationScopeMemory,
): Promise<DisambiguationPromptResult | null> {
  if (!isVercelQueryRequiringProjectScope(message)) {
    return null;
  }
  if (isCrossEntityExplicit(message)) {
    return null;
  }
  if (scopeMemory.vercel?.projectId) {
    return null;
  }

  const connection = await checkVercelConnection(svc, userContext.organizationId);
  if (!connection.isConnected) {
    return null;
  }

  const projectsResult = await executeListVercelProjectsTool(
    svc,
    userContext,
    connection.defaultTeamId,
  );
  const projects = Array.isArray((projectsResult as { projects?: unknown[] }).projects)
    ? ((projectsResult as { projects: Array<Record<string, unknown>> }).projects ?? [])
    : [];

  if (projects.length <= 1) {
    if (projects.length === 1) {
      const only = projects[0];
      const nextScope = await svc.getConversationScopeMemory(conversationId);
      await svc.mergeAndSaveConversationScope(conversationId, nextScope, {
        vercel: {
          teamId: (projectsResult as { teamId?: string | null }).teamId ?? connection.defaultTeamId,
          projectId: safeString(only.id) ?? undefined,
          projectName: safeString(only.name) ?? undefined,
        },
      });
    }
    return null;
  }

  const normalized = message.toLowerCase();
  const directMatch = projects.find((project) => {
    const name = safeString(project.name)?.toLowerCase();
    return !!name && normalized.includes(name);
  });
  if (directMatch) {
    const nextScope = await svc.getConversationScopeMemory(conversationId);
    await svc.mergeAndSaveConversationScope(conversationId, nextScope, {
      vercel: {
        teamId: (projectsResult as { teamId?: string | null }).teamId ?? connection.defaultTeamId,
        projectId: safeString(directMatch.id) ?? undefined,
        projectName: safeString(directMatch.name) ?? undefined,
      },
    });
    return null;
  }

  const options: DisambiguationOption[] = projects
    .map((project) => ({
      id: safeString(project.id) ?? '',
      label: safeString(project.name) ?? 'Unnamed project',
      description: safeString(project.framework) ?? undefined,
      metadata: {
        projectId: safeString(project.id) ?? undefined,
        projectName: safeString(project.name) ?? undefined,
        teamId: (projectsResult as { teamId?: string | null }).teamId ?? connection.defaultTeamId,
      },
    }))
    .filter((option) => option.id)
    .slice(0, 30);

  if (options.length === 0) return null;

  const pendingId = createId();
  const expiresAt = new Date(Date.now() + PENDING_DISAMBIGUATION_TTL_SECONDS * 1000).toISOString();
  const pendingPayload: PendingDisambiguation = {
    id: pendingId,
    status: 'pending',
    intent: 'vercel',
    scope: 'vercel.project',
    orgId: userContext.organizationId,
    userId: userContext.userId,
    conversationId,
    message,
    options,
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  if (svc.redis.isAvailable()) {
    await svc.redis.set(
      `${PENDING_DISAMBIGUATION_KEY_PREFIX}${pendingId}`,
      JSON.stringify(pendingPayload),
      PENDING_DISAMBIGUATION_TTL_SECONDS,
    );
  }

  return {
    type: 'disambiguation_prompt',
    pendingId,
    scope: 'vercel.project',
    title: 'Select a Vercel project',
    description: 'I need a single project before I fetch deployment details. Pick one to continue.',
    options,
    required: true,
    expiresAt,
    conversationId,
    originTool: 'listVercelProjects',
  };
}

export function messageNeedsPosthog(message: string): boolean {
  return /posthog|product analytics|web analytics|conversion rate|page\s*visits?|pageviews?|marketing metrics|funnel|unique users?/i.test(
    message,
  );
}

export function needsPosthogIntegrationPreflight(
  message: string,
  routedPlan: RoutedMessagePlan,
  mentionedIntegrations: IntegrationMentionProvider[] = [],
): boolean {
  // Never short-circuit a multi-domain turn (e.g. "summarize today's meeting
  // and check our conversion rate"): let the other tools answer and let the
  // PostHog tool emit its connect card in-stream.
  const otherCandidates = (routedPlan.candidateIntents ?? []).filter(
    (intent) => intent !== 'posthog' && intent !== 'general',
  );
  if (otherCandidates.length > 0) return false;

  const otherMentions = mentionedIntegrations.filter((provider) => provider !== 'posthog');
  if (otherMentions.length > 0) return false;

  if (routedPlan.primaryIntent === 'posthog') return true;
  if (mentionedIntegrations.includes('posthog')) return true;
  if (
    messageNeedsPosthog(message) &&
    !/\b(meeting|meetings|transcript|calendar|linear|notion|github|vercel|gmail|email|emails)\b/i.test(
      message,
    )
  ) {
    return true;
  }
  return routedPlan.selectedTools.includes('prepareCreateSchedule') && messageNeedsPosthog(message);
}

export function isPosthogReconnectStatus(status: { status?: string; error?: string }): boolean {
  if (status.status === 'error') return true;
  return typeof status.error === 'string' && /reconnect posthog|finish setup/i.test(status.error);
}

export function isPosthogAuthListFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /reconnect posthog|finish setup|not connected|isn't connected|is not connected|select (a )?posthog project|permission_denied|don't have access|do not have access/i.test(
    message,
  );
}

/**
 * Preflight PostHog before the agent loop: connect/reconnect cards first,
 * then project disambiguation. Also covers schedule/automation asks that
 * clearly need PostHog analytics.
 */
export async function maybeBuildPosthogIntegrationPreflight(
  svc: ChatService,
  message: string,
  userContext: UserContext,
  conversationId: string,
  routedPlan: RoutedMessagePlan,
  scopeMemory: ConversationScopeMemory,
  orgSettings: OrganizationToolSettings,
  mentionedIntegrations: IntegrationMentionProvider[] = [],
): Promise<
  | DisambiguationPromptResult
  | {
      type: 'connect_prompt';
      notConnected: true;
      integrationType: 'posthog';
      integrationName: 'PostHog';
      reason: string;
      requiredAction: string;
      scope: string;
      toolName: string;
      message: string;
      resume: { message: string };
    }
  | null
> {
  if (!needsPosthogIntegrationPreflight(message, routedPlan, mentionedIntegrations)) {
    return null;
  }

  const status = await svc.mcpToolBridge
    .getPosthogStatus(userContext.organizationId)
    .catch((error) => {
      svc.logger.warn(`Failed to check PostHog status for preflight: ${String(error)}`);
      return {
        isConnected: orgSettings.hasPosthogConnected,
        status: orgSettings.hasPosthogConnected ? 'connected' : 'disconnected',
        error: undefined as string | undefined,
        projectId: orgSettings.posthogProjectId,
        projectName: orgSettings.posthogProjectName,
        organizationId: orgSettings.posthogOrganizationId,
        organizationName: orgSettings.posthogOrganizationName,
      };
    });

  const needsReconnect = isPosthogReconnectStatus(status);

  if (!status.isConnected || needsReconnect) {
    return {
      type: 'connect_prompt',
      notConnected: true,
      integrationType: 'posthog',
      integrationName: 'PostHog',
      reason: needsReconnect ? 'reconnect_required' : 'not_connected',
      requiredAction: needsReconnect ? 'reconnect' : 'connect',
      scope: 'posthog:read',
      toolName: 'posthogProjectStatus',
      message: needsReconnect
        ? "I can help with that, but PostHog needs to be reconnected. Reconnect it and I'll continue."
        : "I can help with that, but PostHog isn't connected yet. Connect it and I'll continue.",
      resume: { message },
    };
  }

  // Project selection only when project-scoped tools or analytics schedules need a project.
  const needsProject =
    routedPlan.primaryIntent === 'posthog' ||
    routedPlan.selectedTools.some((toolName) => POSTHOG_PROJECT_SCOPED_TOOL_NAMES.has(toolName)) ||
    (routedPlan.selectedTools.includes('prepareCreateSchedule') && messageNeedsPosthog(message));

  if (!needsProject) {
    return null;
  }

  return svc.maybeBuildPosthogProjectDisambiguationPrompt(
    message,
    userContext,
    conversationId,
    {
      ...routedPlan,
      // Force project disambiguation path even for schedule intents.
      primaryIntent: 'posthog',
      selectedTools: routedPlan.selectedTools.some((toolName) =>
        POSTHOG_PROJECT_SCOPED_TOOL_NAMES.has(toolName),
      )
        ? routedPlan.selectedTools
        : [...routedPlan.selectedTools, 'posthogAskAnalytics'],
    },
    scopeMemory,
    {
      ...orgSettings,
      hasPosthogConnected: true,
      posthogProjectId: status.projectId ?? orgSettings.posthogProjectId,
      posthogProjectName: status.projectName ?? orgSettings.posthogProjectName,
      posthogOrganizationId: status.organizationId ?? orgSettings.posthogOrganizationId,
      posthogOrganizationName: status.organizationName ?? orgSettings.posthogOrganizationName,
    },
  );
}

export async function maybeBuildPosthogProjectDisambiguationPrompt(
  svc: ChatService,
  message: string,
  userContext: UserContext,
  conversationId: string,
  routedPlan: RoutedMessagePlan,
  scopeMemory: ConversationScopeMemory,
  orgSettings: OrganizationToolSettings,
): Promise<
  | DisambiguationPromptResult
  | {
      type: 'connect_prompt';
      notConnected: true;
      integrationType: 'posthog';
      integrationName: 'PostHog';
      reason: string;
      requiredAction: string;
      scope: string;
      toolName: string;
      message: string;
      resume: { message: string };
    }
  | null
> {
  if (routedPlan.primaryIntent !== 'posthog') {
    return null;
  }
  if (
    !routedPlan.selectedTools.some((toolName) => POSTHOG_PROJECT_SCOPED_TOOL_NAMES.has(toolName))
  ) {
    return null;
  }
  if (scopeMemory.posthog?.projectId) {
    return null;
  }
  if (orgSettings.posthogProjectId) {
    const currentScope = await svc.getConversationScopeMemory(conversationId);
    await svc.mergeAndSaveConversationScope(conversationId, currentScope, {
      posthog: {
        organizationId: orgSettings.posthogOrganizationId ?? undefined,
        organizationName: orgSettings.posthogOrganizationName ?? undefined,
        projectId: orgSettings.posthogProjectId,
        projectName: orgSettings.posthogProjectName ?? undefined,
      },
    });
    return null;
  }

  const listResult = await svc.mcpToolBridge
    .listPosthogProjects(userContext)
    .then((projects) => ({ ok: true as const, projects }))
    .catch((error) => {
      svc.logger.warn(`Failed to list PostHog projects for disambiguation: ${String(error)}`);
      return { ok: false as const, error };
    });

  if (!listResult.ok) {
    if (!isPosthogAuthListFailure(listResult.error)) {
      svc.logger.warn(
        `PostHog project listing failed without auth signal; skipping disambiguation: ${String(listResult.error)}`,
      );
      return null;
    }
    return {
      type: 'connect_prompt',
      notConnected: true,
      integrationType: 'posthog',
      integrationName: 'PostHog',
      reason: 'reconnect_required',
      requiredAction: 'reconnect',
      scope: 'posthog:read',
      toolName: 'posthogListProjects',
      message:
        "I can help with that, but PostHog needs to be reconnected. Reconnect it and I'll continue.",
      resume: { message },
    };
  }

  const projects = listResult.projects;
  if (projects.length <= 1) {
    if (projects.length === 1) {
      const only = projects[0];
      const currentScope = await svc.getConversationScopeMemory(conversationId);
      await svc.mergeAndSaveConversationScope(conversationId, currentScope, {
        posthog: {
          organizationId: only.organizationId ?? undefined,
          organizationName: only.organizationName ?? undefined,
          projectId: only.id,
          projectName: only.name,
        },
      });
    }
    return null;
  }

  const normalizedMessage = message.toLowerCase();
  const directMatch = projects.find((project) => {
    const projectName = project.name.toLowerCase();
    const orgName = project.organizationName?.toLowerCase();
    return (
      normalizedMessage.includes(projectName) || (!!orgName && normalizedMessage.includes(orgName))
    );
  });
  if (directMatch) {
    const currentScope = await svc.getConversationScopeMemory(conversationId);
    await svc.mergeAndSaveConversationScope(conversationId, currentScope, {
      posthog: {
        organizationId: directMatch.organizationId ?? undefined,
        organizationName: directMatch.organizationName ?? undefined,
        projectId: directMatch.id,
        projectName: directMatch.name,
      },
    });
    return null;
  }

  const options: DisambiguationOption[] = projects
    .map((project) => ({
      id: project.id,
      label: project.name,
      description: project.organizationName
        ? `Organization: ${project.organizationName}`
        : undefined,
      metadata: {
        organizationId: project.organizationId ?? undefined,
        organizationName: project.organizationName ?? undefined,
        projectId: project.id,
        projectName: project.name,
      },
    }))
    .filter((option) => option.id)
    .slice(0, 30);

  if (options.length === 0) {
    return null;
  }

  const pendingId = createId();
  const expiresAt = new Date(Date.now() + PENDING_DISAMBIGUATION_TTL_SECONDS * 1000).toISOString();
  const pendingPayload: PendingDisambiguation = {
    id: pendingId,
    status: 'pending',
    intent: 'posthog',
    scope: 'posthog.project',
    orgId: userContext.organizationId,
    userId: userContext.userId,
    conversationId,
    message,
    options,
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  if (svc.redis.isAvailable()) {
    await svc.redis.set(
      `${PENDING_DISAMBIGUATION_KEY_PREFIX}${pendingId}`,
      JSON.stringify(pendingPayload),
      PENDING_DISAMBIGUATION_TTL_SECONDS,
    );
  }

  return {
    type: 'disambiguation_prompt',
    pendingId,
    scope: 'posthog.project',
    title: 'Select a PostHog project',
    description: 'Choose the project to use for this analytics query.',
    options,
    required: true,
    expiresAt,
    conversationId,
    originTool: 'posthogListProjects',
  };
}
