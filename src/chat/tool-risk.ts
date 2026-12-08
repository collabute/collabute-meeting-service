import {
  isConnectorToolName,
  isConnectorWriteToolName,
} from '../common/clients/mcp-connector-tools';

/**
 * Tool risk classification registry.
 *
 * Every tool the AI can invoke is classified by risk level:
 * - read:            Read-only, no side effects. Safe to call without confirmation.
 * - mutate_internal: Mutates Collabute data. Gated by prepare+confirm pattern.
 * - mutate_external: Mutates external systems. Gated by prepare+confirm pattern.
 * - destructive:     Irreversible destructive operations. Requires explicit confirmation
 *                    and should be reserved for high-privilege contexts.
 *
 * Phase 2 of the AI Safety Plan: confirmation gates enforced for all mutation tools.
 * `confirmAction` is the only tool that actually executes mutations.
 */

export type ToolRisk = 'read' | 'mutate_internal' | 'mutate_external' | 'destructive';

export const TOOL_RISK_REGISTRY: Record<string, ToolRisk> = {
  // Calendar (read-only)
  getUpcomingCalendarEvents: 'read',
  getCalendarEventsForDate: 'read',

  // Meeting (read-only)
  getRecentMeetings: 'read',
  getMeetingSummary: 'read',
  getMeetingTranscript: 'read',
  searchMeetings: 'read',

  // Mutations — already gated by prepare+confirm
  prepareImplementTask: 'mutate_external',
  prepareCreateSchedule: 'mutate_internal',
  prepareCreateCalendarEvent: 'mutate_external',
  prepareUpdateCalendarEvent: 'mutate_external',
  prepareDeleteCalendarEvent: 'destructive',

  // Booking tools (Calendly / Cal.com)
  listBookingEventTypes: 'read',
  getBookingAvailableTimes: 'read',
  prepareCreateSchedulingLink: 'mutate_external',
  prepareBookMeeting: 'mutate_external',
  prepareCancelBooking: 'destructive',
  prepareRescheduleBooking: 'mutate_external',
  confirmAction: 'mutate_internal',

  // Vercel (read-only)
  listVercelTeams: 'read',
  listVercelProjects: 'read',
  getVercelProject: 'read',
  listVercelDeployments: 'read',
  getVercelDeployment: 'read',
  getVercelDeploymentBuildLogs: 'read',
  getVercelRuntimeLogs: 'read',
  getVercelBillingCharges: 'read',
  summarizeVercelBilling: 'read',
  findVercelBillingOptimizationGaps: 'read',
  getVercelAccessLink: 'read',
  fetchVercelUrl: 'read',

  // Notion (read)
  searchNotion: 'read',
  getNotionPage: 'read',
  getNotionDataSource: 'read',
  queryNotionDataSource: 'read',

  // Notion (mutations — gated by prepare+confirm)
  prepareCreateNotionPage: 'mutate_external',
  prepareUpdateNotionPage: 'mutate_external',

  // Insights (read-only)
  getProductInsights: 'read',
  getBuildRecommendations: 'read',
  searchFeedback: 'read',
  getFeedbackItem: 'read',
  getPainPointDetails: 'read',
  getFeatureRequestDetails: 'read',

  // Remote MCP connector tools (`linear_*` reads, `prepare_linear_*` writes)
  // are listed per user at request time; getToolRisk classifies them by name.

  // Disambiguation (system interaction)
  requestDisambiguation: 'read',
  resolveDisambiguationSelection: 'read',

  // Workspace context (read)
  fetchWorkspaceContext: 'read',

  // Company brain (organization-scoped reads and confirmed internal writes)
  searchCompanyBrain: 'read',
  getCompanyBrainSource: 'read',
  listCompanyBrainImports: 'read',
  getCompanyBrainIngestionStatus: 'read',
  prepareCompanyBrainIngestion: 'mutate_internal',
  prepareCompanyBrainCorrection: 'mutate_internal',
  prepareCompanyBrainRemoval: 'destructive',

  // Web search (read-only, no integration required)
  webSearch: 'read',
  fetchWebPage: 'read',
  findPeople: 'read',
  lookupPerson: 'read',

  // What Flow remembers about the user (gateway memory.* MCP tools). Writes run
  // without prepare + confirm, behind the per-turn guard in memory-write-guard.ts.
  memory_list: 'read',
  memory_read: 'read',
  memory_write: 'mutate_internal',
  memory_delete: 'mutate_internal',

  // The user's own private meeting notes. Appends without prepare + confirm,
  // behind a per-user rate limit in tool-ratelimit.ts.
  addMeetingNote: 'mutate_internal',

  // A message in the user's own inbox. Runs without prepare + confirm, behind
  // a per-user rate limit in tool-ratelimit.ts.
  notifyUser: 'mutate_internal',

  // GitHub (read-only + coding-agent proposal)
  githubListRepositories: 'read',
  githubSearchIssues: 'read',
  githubGetIssue: 'read',
  githubSearchPullRequests: 'read',
  githubGetPullRequest: 'read',
  githubGetFile: 'read',
  githubListWorkflowRuns: 'read',
  githubProposeAction: 'mutate_internal',

  // PostHog (read-only)
  posthogListProjects: 'read',
  posthogProjectStatus: 'read',
  posthogListDashboards: 'read',
  posthogGetDashboard: 'read',
  posthogListInsights: 'read',
  posthogGetInsight: 'read',
  posthogAskAnalytics: 'read',
  posthogValidateQuery: 'read',
  posthogRunQuery: 'read',
  posthogListErrors: 'read',
  posthogGetError: 'read',
  posthogWebAnalyticsDigest: 'read',
  posthogLlmCostSummary: 'read',
  posthogSearchDocs: 'read',

  // Gmail (read-only)
  gmailGetProfile: 'read',
  gmailListLabels: 'read',
  gmailSearchMessages: 'read',
  gmailGetMessage: 'read',
  gmailGetThread: 'read',
  gmailGetAttachment: 'read',

  // Chat artifacts & background/Mac agent jobs
  createArtifact: 'mutate_internal',
  startBackgroundJob: 'mutate_internal',
  delegateToAgent: 'mutate_internal',
  followUpAgentJob: 'mutate_internal',
  steerAgentJob: 'mutate_internal',
  answerAgentJob: 'mutate_internal',
  stopAgentJob: 'mutate_internal',
  checkAgentJob: 'read',

  // Browser tools (commits guarded in-tool by fill review / confirmation)
  connectChrome: 'read',
  browserListTabs: 'read',
  browserOpen: 'read',
  browserSnapshot: 'read',
  browserRead: 'read',
  browserScroll: 'read',
  browserWaitFor: 'read',
  browserWaitForUser: 'read',
  browserFill: 'mutate_internal',
  browserClick: 'mutate_internal',

  // Cloud browser tools (background jobs; commits guarded by approval)
  cloudBrowserOpen: 'read',
  cloudBrowserRead: 'read',
  cloudBrowserScroll: 'read',
  cloudBrowserBack: 'read',
  cloudBrowserNeedsSignIn: 'read',
  cloudBrowserClick: 'mutate_internal',
  cloudBrowserType: 'mutate_internal',
};

export const REQUIRES_CONFIRMATION: Set<ToolRisk> = new Set([
  'mutate_internal',
  'mutate_external',
  'destructive',
]);

export function getToolRisk(toolName: string): ToolRisk {
  const registered = TOOL_RISK_REGISTRY[toolName];
  if (registered) return registered;
  // A connector tool the remote server did not mark read-only is a write.
  if (isConnectorToolName(toolName)) {
    return isConnectorWriteToolName(toolName) ? 'mutate_external' : 'read';
  }
  return 'read';
}

export function requiresConfirmation(toolName: string): boolean {
  return REQUIRES_CONFIRMATION.has(getToolRisk(toolName));
}

export function getMutationToolsInPlan(toolNames: string[]): Array<{
  toolName: string;
  risk: ToolRisk;
  hasConfirmation: boolean;
}> {
  return toolNames
    .filter((name) => getToolRisk(name) !== 'read')
    .map((name) => ({
      toolName: name,
      risk: getToolRisk(name),
      hasConfirmation: name.startsWith('prepare') || name === 'confirmAction',
    }));
}

/**
 * Returns true if any tool in the plan is a direct mutation (not gated by prepare+confirm).
 * After Phase 2, all mutate_external tools should be prepare tools, so this should
 * only trigger if old direct-mutation tool names appear in the plan.
 */
export function hasUngatedMutations(toolNames: string[]): boolean {
  return toolNames.some(
    (name) => getToolRisk(name) === 'mutate_external' && !name.startsWith('prepare'),
  );
}
