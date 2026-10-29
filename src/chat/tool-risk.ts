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
  searchMeetings: 'read',
  getTaskSuggestions: 'read',

  // Task (read)
  getTaskCreationContext: 'read',
  getMyTasks: 'read',
  getOverdueTasks: 'read',
  searchTasks: 'read',
  getProjectStatus: 'read',
  getRecentActivity: 'read',

  // Task (mutations — already gated by prepare+confirm)
  prepareCreateTask: 'mutate_internal',
  prepareBulkCreateTasks: 'mutate_internal',
  prepareUpdateTask: 'mutate_internal',
  prepareAssignTask: 'mutate_internal',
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

  // Slack (read)
  getSlackConversations: 'read',
  searchSlackMessages: 'read',
  listSlackChannels: 'read',
  getSlackChannelInfo: 'read',
  listSlackUsers: 'read',
  getSlackUserInfo: 'read',
  getSlackThreadReplies: 'read',

  // Slack (mutation — now gated by prepare+confirm)
  prepareSendSlackMessage: 'mutate_external',
  sendSlackMessage: 'mutate_external', // Legacy direct tool — should NOT appear in tool plans

  // Microsoft Teams (read)
  getTeamsConversations: 'read',
  searchTeamsMessages: 'read',
  listTeamsChannels: 'read',
  getTeamsChannelInfo: 'read',
  listTeamsUsers: 'read',
  getTeamsUserInfo: 'read',
  getTeamsThreadReplies: 'read',

  // Microsoft Teams (mutation — gated by prepare+confirm)
  prepareSendTeamsMessage: 'mutate_external',
  sendTeamsMessage: 'mutate_external', // Legacy direct tool — should NOT appear in tool plans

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

  // Linear agent (mutations — gated by prepare+confirm)
  prepareCreateLinearSubIssue: 'mutate_external',
  prepareUpdateLinearIssue: 'mutate_external',

  // Linear agent (read)
  findRelatedMeetings: 'read',
  getIssueContext: 'read',

  // Jira agent (mutations — gated by prepare+confirm)
  prepareCreateJiraSubTask: 'mutate_external',
  prepareUpdateJiraIssue: 'mutate_external',

  // Jira agent (read)
  getJiraIssueContext: 'read',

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
