import {
  isConnectorToolName,
  isConnectorWriteToolName,
} from '../common/clients/mcp-connector-tools';
import { FLOW_MEMORY_WRITE_TOOL_NAMES } from '../common/clients/mcp-memory-tools';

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

  // What Flow remembers about the user (gateway memory.* MCP tools)
  memory_list: 'read',
  memory_read: 'read',
  memory_write: 'mutate_internal',
  memory_delete: 'mutate_internal',
};

/**
 * Writes that run without prepare + confirm. memory_write and memory_delete
 * only change what Flow remembers about the user who is talking to it: the
 * gateway scopes them to that user's own memories, nobody else sees them, and
 * the user can read, correct or delete them at any time. Asking "save this
 * memory?" on every turn would defeat the point, unlike a Linear issue or a
 * Slack message, which other people see and which needs a confirmation.
 */
const CONFIRMATION_EXEMPT_TOOLS: ReadonlySet<string> = FLOW_MEMORY_WRITE_TOOL_NAMES;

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
  if (CONFIRMATION_EXEMPT_TOOLS.has(toolName)) return false;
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
