import { Permission } from '../common/guards/permissions.guard';
import type { ConnectorToolDescriptor } from '../common/clients/mcp-tool-bridge.client';
import { connectorProviderForToolName } from '../common/clients/mcp-connector-tools';
import { isFlowMemoryToolName } from '../common/clients/mcp-memory-tools';

export interface ToolAuthorizationUserContext {
  organizationId: string;
  role?: string | null;
  permissions?: string[];
}

export interface OrganizationToolSettings {
  hasVercelConnected: boolean;
  hasPosthogConnected: boolean;
  posthogOrganizationId?: string | null;
  posthogOrganizationName?: string | null;
  posthogProjectId?: string | null;
  posthogProjectName?: string | null;
  hasNotionConnected: boolean;
  hasGmailConnected?: boolean;
  hasInsightsFeature: boolean;
  hasVercelBillingAccess: boolean;
  /** Booking tools the user has connected (Calendly / Cal.com). */
  bookingProviders?: Array<'calendly' | 'calcom'>;
  /**
   * Tools from the user's own remote MCP connectors (Linear), listed by the
   * gateway for this request. Empty when none is connected or the gateway is down.
   */
  connectorTools?: ConnectorToolDescriptor[];
  /**
   * The gateway's memory tools (memory_list/read/write/delete) listed for the
   * user. Empty until the gateway's memory store offers them.
   */
  memoryTools?: ConnectorToolDescriptor[];
}

export interface ToolAuthorizationResult {
  allowed: boolean;
  reason?: string;
}

const ROLE_ORDER = ['member', 'admin', 'owner'] as const;

/** Hands work to a coding agent; gated like the task writes it used to start from. */
const IMPLEMENT_TOOLS = new Set(['prepareImplementTask']);

const VERCEL_READ_TOOLS = new Set([
  'listVercelTeams',
  'listVercelProjects',
  'getVercelProject',
  'listVercelDeployments',
  'getVercelDeployment',
  'getVercelDeploymentBuildLogs',
  'getVercelRuntimeLogs',
  'getVercelAccessLink',
  'fetchVercelUrl',
]);

const VERCEL_BILLING_TOOLS = new Set([
  'getVercelBillingCharges',
  'summarizeVercelBilling',
  'findVercelBillingOptimizationGaps',
]);

const GITHUB_READ_TOOLS = new Set([
  'githubListRepositories',
  'githubSearchIssues',
  'githubGetIssue',
  'githubSearchPullRequests',
  'githubGetPullRequest',
  'githubGetFile',
  'githubListWorkflowRuns',
]);

const GITHUB_PROPOSE_TOOLS = new Set(['githubProposeAction']);

const POSTHOG_READ_TOOLS = new Set([
  'posthogListProjects',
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
  'posthogSearchDocs',
]);

const NOTION_READ_TOOLS = new Set([
  'searchNotion',
  'getNotionPage',
  'getNotionDataSource',
  'queryNotionDataSource',
]);

const NOTION_WRITE_TOOLS = new Set(['prepareCreateNotionPage', 'prepareUpdateNotionPage']);

const GMAIL_READ_TOOLS = new Set([
  'gmailGetProfile',
  'gmailListLabels',
  'gmailSearchMessages',
  'gmailGetMessage',
  'gmailGetThread',
  'gmailGetAttachment',
]);

const INSIGHTS_TOOLS = new Set([
  'getProductInsights',
  'getBuildRecommendations',
  'searchFeedback',
  'getFeedbackItem',
  'getPainPointDetails',
  'getFeatureRequestDetails',
]);

const COMPANY_BRAIN_READ_TOOLS = new Set([
  'searchCompanyBrain',
  'getCompanyBrainSource',
  'listCompanyBrainImports',
  'getCompanyBrainIngestionStatus',
]);

const COMPANY_BRAIN_WRITE_TOOLS = new Set([
  'prepareCompanyBrainIngestion',
  'prepareCompanyBrainCorrection',
  'prepareCompanyBrainRemoval',
]);

const BOOKING_TOOLS = new Set([
  'listBookingEventTypes',
  'getBookingAvailableTimes',
  'prepareCreateSchedulingLink',
  'prepareBookMeeting',
  'prepareCancelBooking',
  'prepareRescheduleBooking',
]);

const ALWAYS_ALLOWED_TOOLS = new Set([
  'fetchWorkspaceContext',
  'getWorkspaceContext',
  'getUpcomingCalendarEvents',
  'getCalendarEventsForDate',
  'getRecentMeetings',
  'getMeetingSummary',
  'getMeetingTranscript',
  'searchMeetings',
  // Appends to the user's own notes on a meeting they can open (checked when it runs).
  'addMeetingNote',
  // Creates downloadable chat files (HTML, PDF, DOCX, image) and background jobs for the user.
  'createArtifact',
  'startBackgroundJob',
  // Web lookups are read-only and need no integration connection; the tools only
  // exist when CONTEXT_DEV_API_KEY or TAVILY_API_KEY is configured (WebSearchClient
  // gates availability; the people lookups need Context.dev).
  'webSearch',
  'fetchWebPage',
  'findPeople',
  'lookupPerson',
  // Tool-discovery meta-tools (progressive disclosure). They only surface/activate
  // tools that already passed authorization, so they are always safe to expose.
  'search_tools',
  'load_tools',
  // Only ever messages the current user's own inbox; the recipient comes from
  // the run's user context, never from tool input.
  'notifyUser',
]);

/**
 * Display-only metadata describing which integration/feature a tool belongs to.
 * Used by the tool registry to explain search results — NOT for gating
 * (gating already happened via authorizeToolAccess / filterAuthorizedTools).
 */
export function getToolIntegrationMeta(toolName: string): {
  requiredIntegration?: 'slack' | 'vercel' | 'github' | 'linear' | 'posthog' | 'notion' | 'gmail';
  requiredFeature?: 'insights' | 'vercelBilling';
} {
  if (connectorProviderForToolName(toolName)?.id === 'linear') {
    return { requiredIntegration: 'linear' };
  }
  if (VERCEL_BILLING_TOOLS.has(toolName)) {
    return { requiredIntegration: 'vercel', requiredFeature: 'vercelBilling' };
  }
  if (VERCEL_READ_TOOLS.has(toolName)) {
    return { requiredIntegration: 'vercel' };
  }
  if (GITHUB_READ_TOOLS.has(toolName) || GITHUB_PROPOSE_TOOLS.has(toolName)) {
    return { requiredIntegration: 'github' };
  }
  if (POSTHOG_READ_TOOLS.has(toolName)) {
    return { requiredIntegration: 'posthog' };
  }
  if (NOTION_READ_TOOLS.has(toolName) || NOTION_WRITE_TOOLS.has(toolName)) {
    return { requiredIntegration: 'notion' };
  }
  if (GMAIL_READ_TOOLS.has(toolName)) {
    return { requiredIntegration: 'gmail' };
  }
  if (INSIGHTS_TOOLS.has(toolName)) {
    return { requiredFeature: 'insights' };
  }
  return {};
}

const hasRoleAtLeast = (
  role: string | null | undefined,
  minimum: 'member' | 'admin' | 'owner',
): boolean => {
  const normalizedRole = (role ?? 'member').toLowerCase() as (typeof ROLE_ORDER)[number];
  const roleIndex = ROLE_ORDER.indexOf(normalizedRole);
  const minimumIndex = ROLE_ORDER.indexOf(minimum);
  return roleIndex >= minimumIndex;
};

const hasAnyPermission = (
  userContext: ToolAuthorizationUserContext,
  requiredPermissions: string[],
): boolean => {
  const permissions = userContext.permissions ?? [];
  if (permissions.length === 0) {
    return false;
  }
  return requiredPermissions.some((permission) => permissions.includes(permission));
};

const canReadIntegrations = (userContext: ToolAuthorizationUserContext): boolean => {
  const permissions = userContext.permissions ?? [];
  if (permissions.length === 0) {
    return true;
  }

  return (
    hasRoleAtLeast(userContext.role, 'admin') ||
    hasAnyPermission(userContext, [
      Permission.INTEGRATION_VIEW,
      Permission.INTEGRATION_CONFIGURE,
      Permission.INTEGRATION_CONNECT,
      Permission.INTEGRATION_DISCONNECT,
    ])
  );
};

const canWriteIntegrations = (userContext: ToolAuthorizationUserContext): boolean => {
  const permissions = userContext.permissions ?? [];
  if (permissions.length === 0) {
    return true;
  }

  return (
    hasRoleAtLeast(userContext.role, 'admin') ||
    hasAnyPermission(userContext, [
      Permission.INTEGRATION_CONFIGURE,
      Permission.INTEGRATION_CONNECT,
      Permission.INTEGRATION_DISCONNECT,
    ])
  );
};

const canWriteTasks = (userContext: ToolAuthorizationUserContext): boolean => {
  const permissions = userContext.permissions ?? [];
  if (permissions.length === 0) {
    return true;
  }

  return (
    hasRoleAtLeast(userContext.role, 'admin') ||
    hasAnyPermission(userContext, [Permission.TASK_CREATE, Permission.TASK_SYNC])
  );
};

const canReadInsights = (userContext: ToolAuthorizationUserContext): boolean => {
  const permissions = userContext.permissions ?? [];
  if (permissions.length === 0) {
    return true;
  }

  return (
    hasRoleAtLeast(userContext.role, 'admin') ||
    hasAnyPermission(userContext, [
      Permission.MEETING_VIEW,
      Permission.ACTIVITY_VIEW,
      Permission.ORG_VIEW,
    ])
  );
};

const canReadCompanyBrain = (userContext: ToolAuthorizationUserContext): boolean => {
  return Boolean(userContext.organizationId);
};

const canWriteCompanyBrain = (userContext: ToolAuthorizationUserContext): boolean => {
  return (
    hasRoleAtLeast(userContext.role, 'admin') ||
    hasAnyPermission(userContext, [Permission.ORG_UPDATE])
  );
};

export function authorizeToolAccess(
  toolName: string,
  userContext: ToolAuthorizationUserContext,
  orgSettings: OrganizationToolSettings,
): ToolAuthorizationResult {
  if (ALWAYS_ALLOWED_TOOLS.has(toolName)) {
    return { allowed: true };
  }

  if (BOOKING_TOOLS.has(toolName)) {
    return orgSettings.bookingProviders?.length
      ? { allowed: true }
      : { allowed: false, reason: 'No booking tool (Calendly or Cal.com) is connected.' };
  }

  if (COMPANY_BRAIN_READ_TOOLS.has(toolName)) {
    return canReadCompanyBrain(userContext)
      ? { allowed: true }
      : { allowed: false, reason: 'You do not have permission to read the company brain.' };
  }

  if (COMPANY_BRAIN_WRITE_TOOLS.has(toolName)) {
    return canWriteCompanyBrain(userContext)
      ? { allowed: true }
      : {
          allowed: false,
          reason:
            'Organization admin or update permission is required to modify the company brain.',
        };
  }

  if (IMPLEMENT_TOOLS.has(toolName)) {
    if (!canWriteTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to modify tasks.' };
    }
    return { allowed: true };
  }

  const connector = connectorProviderForToolName(toolName);
  if (connector) {
    // No canRead/WriteIntegrations role check here: those gate org-level
    // integrations shared by the workspace. Connector tools act on the user's
    // own per-user OAuth connection, so they can only see and change what that
    // user already can. The gateway listed this tool for the user's token, and
    // its writes are gated by prepare + confirm.
    return orgSettings.connectorTools?.some((tool) => tool.toolName === toolName)
      ? { allowed: true }
      : { allowed: false, reason: `${connector.displayName} is not connected.` };
  }

  if (isFlowMemoryToolName(toolName)) {
    // The user's own memories: no role check, since the gateway only lets the
    // token read and change memories of the user it was minted for.
    return orgSettings.memoryTools?.some((tool) => tool.toolName === toolName)
      ? { allowed: true }
      : { allowed: false, reason: 'Flow memory is not available yet.' };
  }

  if (VERCEL_READ_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access Vercel tools.' };
    }
    return { allowed: true };
  }

  if (VERCEL_BILLING_TOOLS.has(toolName)) {
    if (!orgSettings.hasVercelBillingAccess) {
      return { allowed: false, reason: 'Vercel billing tools are disabled for this organization.' };
    }
    if (!canReadIntegrations(userContext)) {
      return {
        allowed: false,
        reason: 'You do not have permission to access Vercel billing tools.',
      };
    }
    return { allowed: true };
  }

  if (GITHUB_READ_TOOLS.has(toolName) || GITHUB_PROPOSE_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access GitHub tools.' };
    }
    return { allowed: true };
  }

  if (POSTHOG_READ_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access PostHog tools.' };
    }
    return { allowed: true };
  }

  if (NOTION_READ_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access Notion tools.' };
    }
    return { allowed: true };
  }

  if (NOTION_WRITE_TOOLS.has(toolName)) {
    if (!canWriteIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to modify Notion content.' };
    }
    return { allowed: true };
  }

  if (GMAIL_READ_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access Gmail tools.' };
    }
    return { allowed: true };
  }

  if (INSIGHTS_TOOLS.has(toolName)) {
    if (!orgSettings.hasInsightsFeature) {
      return {
        allowed: false,
        reason: 'Product insights tools are disabled for this organization.',
      };
    }
    if (!canReadInsights(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access product insights.' };
    }
    return { allowed: true };
  }

  if (toolName === 'confirmAction') {
    // Mirrors the per-provider gates above: any connected integration whose
    // write tools (Notion, bookings) this user could authorize, a write tool on
    // one of the user's own connectors, coding-agent work, company brain, or
    // the user's own calendar / schedule / browser actions.
    const hasIntegrationWriteAccess =
      orgSettings.hasNotionConnected && canWriteIntegrations(userContext);
    const hasConnectorWriteTool =
      orgSettings.connectorTools?.some((tool) => !tool.readOnly) ?? false;
    const hasBookingWriteTool = (orgSettings.bookingProviders?.length ?? 0) > 0;
    const hasPersonalWriteAccess = Boolean(userContext.organizationId);
    const allowed =
      hasIntegrationWriteAccess ||
      hasConnectorWriteTool ||
      hasBookingWriteTool ||
      hasPersonalWriteAccess ||
      canWriteTasks(userContext) ||
      canWriteCompanyBrain(userContext);

    return allowed
      ? { allowed: true }
      : { allowed: false, reason: 'You do not have permission to confirm pending actions.' };
  }

  return { allowed: true };
}

export function filterAuthorizedToolNames(
  toolNames: string[],
  userContext: ToolAuthorizationUserContext,
  orgSettings: OrganizationToolSettings,
): string[] {
  return toolNames.filter(
    (toolName) => authorizeToolAccess(toolName, userContext, orgSettings).allowed,
  );
}
