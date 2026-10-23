import { Permission } from '../common/guards/permissions.guard';

export interface ToolAuthorizationUserContext {
  organizationId: string;
  role?: string | null;
  permissions?: string[];
}

export interface OrganizationToolSettings {
  activeTaskProvider: 'LINEAR' | 'JIRA' | 'COLLABUTE' | null;
  hasSlackConnected: boolean;
  hasTeamsConnected: boolean;
  hasVercelConnected: boolean;
  hasPosthogConnected: boolean;
  posthogOrganizationId?: string | null;
  posthogOrganizationName?: string | null;
  posthogProjectId?: string | null;
  posthogProjectName?: string | null;
  hasNotionConnected: boolean;
  hasInsightsFeature: boolean;
  hasVercelBillingAccess: boolean;
  /** Booking tools the user has connected (Calendly / Cal.com). */
  bookingProviders?: Array<'calendly' | 'calcom'>;
}

export interface ToolAuthorizationResult {
  allowed: boolean;
  reason?: string;
}

const ROLE_ORDER = ['member', 'admin', 'owner'] as const;

const TASK_READ_TOOLS = new Set([
  'getTaskCreationContext',
  'getMyTasks',
  'getOverdueTasks',
  'searchTasks',
  'getProjectStatus',
  'getRecentActivity',
  'getTaskSuggestions',
]);

const TASK_WRITE_TOOLS = new Set([
  'prepareCreateTask',
  'prepareBulkCreateTasks',
  'prepareUpdateTask',
  'prepareBulkUpdateTasks',
  'prepareAssignTask',
  'prepareImplementTask',
]);

const SLACK_READ_TOOLS = new Set([
  'getSlackConversations',
  'searchSlackMessages',
  'listSlackChannels',
  'getSlackChannelInfo',
  'listSlackUsers',
  'getSlackUserInfo',
  'getSlackThreadReplies',
]);

const SLACK_WRITE_TOOLS = new Set(['prepareSendSlackMessage']);

const TEAMS_READ_TOOLS = new Set([
  'getTeamsConversations',
  'searchTeamsMessages',
  'listTeamsChannels',
  'getTeamsChannelInfo',
  'listTeamsUsers',
  'getTeamsUserInfo',
  'getTeamsThreadReplies',
]);

const TEAMS_WRITE_TOOLS = new Set(['prepareSendTeamsMessage']);

const LINEAR_READ_TOOLS = new Set(['findRelatedMeetings', 'getIssueContext']);
const LINEAR_WRITE_TOOLS = new Set(['prepareCreateLinearSubIssue', 'prepareUpdateLinearIssue']);

const JIRA_READ_TOOLS = new Set(['findRelatedMeetings', 'getJiraIssueContext']);
const JIRA_WRITE_TOOLS = new Set(['prepareCreateJiraSubTask', 'prepareUpdateJiraIssue']);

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
  'searchMeetings',
  // Web search is read-only and needs no integration connection; the tools only
  // exist when TAVILY_API_KEY is configured (WebSearchClient gates availability).
  'webSearch',
  'fetchWebPage',
  // Tool-discovery meta-tools (progressive disclosure). They only surface/activate
  // tools that already passed authorization, so they are always safe to expose.
  'search_tools',
  'load_tools',
]);

/**
 * Display-only metadata describing which integration/feature a tool belongs to.
 * Used by the tool registry to explain search results — NOT for gating
 * (gating already happened via authorizeToolAccess / filterAuthorizedTools).
 */
export function getToolIntegrationMeta(toolName: string): {
  requiredIntegration?:
    | 'slack'
    | 'teams'
    | 'vercel'
    | 'github'
    | 'linear'
    | 'jira'
    | 'posthog'
    | 'notion'
    | 'gmail';
  requiredFeature?: 'insights' | 'vercelBilling';
} {
  if (SLACK_READ_TOOLS.has(toolName) || SLACK_WRITE_TOOLS.has(toolName)) {
    return { requiredIntegration: 'slack' };
  }
  if (TEAMS_READ_TOOLS.has(toolName) || TEAMS_WRITE_TOOLS.has(toolName)) {
    return { requiredIntegration: 'teams' };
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
  if (LINEAR_READ_TOOLS.has(toolName) || LINEAR_WRITE_TOOLS.has(toolName)) {
    return { requiredIntegration: 'linear' };
  }
  if (JIRA_READ_TOOLS.has(toolName) || JIRA_WRITE_TOOLS.has(toolName)) {
    return { requiredIntegration: 'jira' };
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

const canReadTasks = (userContext: ToolAuthorizationUserContext): boolean => {
  const permissions = userContext.permissions ?? [];
  if (permissions.length === 0) {
    return true;
  }

  return (
    hasRoleAtLeast(userContext.role, 'admin') ||
    hasAnyPermission(userContext, [
      Permission.TASK_VIEW,
      Permission.TASK_SYNC,
      Permission.TASK_CREATE,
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

  if (TASK_READ_TOOLS.has(toolName)) {
    if (!canReadTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to view tasks.' };
    }
    return { allowed: true };
  }

  if (TASK_WRITE_TOOLS.has(toolName)) {
    if (!canWriteTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to modify tasks.' };
    }
    return { allowed: true };
  }

  if (SLACK_READ_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access Slack tools.' };
    }
    return { allowed: true };
  }

  if (SLACK_WRITE_TOOLS.has(toolName)) {
    if (!canWriteIntegrations(userContext)) {
      return { allowed: false, reason: 'You do not have permission to send Slack messages.' };
    }
    return { allowed: true };
  }

  if (TEAMS_READ_TOOLS.has(toolName)) {
    if (!canReadIntegrations(userContext)) {
      return {
        allowed: false,
        reason: 'You do not have permission to access Microsoft Teams tools.',
      };
    }
    return { allowed: true };
  }

  if (TEAMS_WRITE_TOOLS.has(toolName)) {
    if (!canWriteIntegrations(userContext)) {
      return {
        allowed: false,
        reason: 'You do not have permission to send Microsoft Teams messages.',
      };
    }
    return { allowed: true };
  }

  if (LINEAR_READ_TOOLS.has(toolName)) {
    if (orgSettings.activeTaskProvider !== 'LINEAR') {
      return { allowed: false, reason: 'Linear is not connected for this organization.' };
    }
    if (!canReadTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access Linear issue data.' };
    }
    return { allowed: true };
  }

  if (LINEAR_WRITE_TOOLS.has(toolName)) {
    if (orgSettings.activeTaskProvider !== 'LINEAR') {
      return { allowed: false, reason: 'Linear is not connected for this organization.' };
    }
    if (!canWriteTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to modify Linear issues.' };
    }
    return { allowed: true };
  }

  if (JIRA_READ_TOOLS.has(toolName)) {
    if (orgSettings.activeTaskProvider !== 'JIRA') {
      return { allowed: false, reason: 'Jira is not connected for this organization.' };
    }
    if (!canReadTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to access Jira issue data.' };
    }
    return { allowed: true };
  }

  if (JIRA_WRITE_TOOLS.has(toolName)) {
    if (orgSettings.activeTaskProvider !== 'JIRA') {
      return { allowed: false, reason: 'Jira is not connected for this organization.' };
    }
    if (!canWriteTasks(userContext)) {
      return { allowed: false, reason: 'You do not have permission to modify Jira issues.' };
    }
    return { allowed: true };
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
    // write tools (Slack/Teams/Notion) this user could authorize, or an
    // active task provider (Linear/Jira) they can write to.
    const hasIntegrationWriteAccess =
      (orgSettings.hasSlackConnected ||
        orgSettings.hasTeamsConnected ||
        orgSettings.hasNotionConnected) &&
      canWriteIntegrations(userContext);
    const allowed =
      hasIntegrationWriteAccess ||
      (orgSettings.activeTaskProvider !== null && canWriteTasks(userContext)) ||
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
