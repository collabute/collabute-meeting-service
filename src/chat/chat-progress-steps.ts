import type { StreamStepInfo, ChatStreamEvent } from './chat.types';
import { CLOUD_BROWSER_TOOL_LABELS } from '../agent-sandbox/cloud-browser.tools';
import { MAC_AGENT_TOOL_LABELS } from './mac-agent-tools';
import { macToolProgressLabel } from './mac-control-tools';
import type { ChatService } from './chat.service';

/** The progress steps a chat stream shows, and the label for each tool call. */

/** "notion.so" from a URL the model passed to browserOpen, or null. */
export function browserHostLabel(raw: string): string | null {
  const trimmed = raw.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return url.hostname.replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

export function buildStepEvent(step: StreamStepInfo): ChatStreamEvent {
  return { type: 'step', step };
}

export function createProgressStep(
  svc: ChatService,
  id: string,
  key: string,
  label: string,
  status: StreamStepInfo['status'],
  source: StreamStepInfo['source'],
  detail?: string,
  toolCallId?: string,
): ChatStreamEvent {
  return buildStepEvent({
    id,
    key,
    label,
    status,
    source,
    detail: detail ? svc.sanitizePublicOutput(detail) : undefined,
    toolCallId,
  });
}

export function getToolProgressLabel(
  svc: ChatService,
  toolName: string,
  args?: Record<string, unknown>,
): string {
  // Handing a step to the user: the notch (and Flow's voice) say what's needed.
  if (toolName === 'browserWaitForUser' && typeof args?.message === 'string') {
    const message = svc
      .sanitizePublicOutput(args.message.replace(/\s+/g, ' ').trim())
      .slice(0, 120);
    if (message) return message;
  }
  if (toolName === 'browserOpen' && typeof args?.url === 'string') {
    const host = browserHostLabel(args.url);
    if (host) return `Opening ${host}`;
  }
  // "Typing in Conductor": the app name comes from the model's arguments.
  const macLabel = macToolProgressLabel(toolName, args, (text) => svc.sanitizePublicOutput(text));
  if (macLabel) return macLabel;
  const labels: Record<string, string> = {
    search_tools: 'Finding the right tools',
    load_tools: 'Loading tools',
    fetchWorkspaceContext: 'Loading workspace context',
    startBackgroundJob: 'Starting a background job',
    ...CLOUD_BROWSER_TOOL_LABELS,
    ...MAC_AGENT_TOOL_LABELS,
    getUpcomingCalendarEvents: 'Checking your calendar',
    getCalendarEventsForDate: 'Checking calendar events',
    listBookingEventTypes: 'Checking your booking pages',
    getBookingAvailableTimes: 'Checking open booking times',
    getRecentMeetings: 'Finding your meetings',
    getMeetingSummary: 'Loading meeting summary',
    getMeetingTranscript: 'Reading the transcript',
    searchMeetings: 'Searching meetings',
    addMeetingNote: 'Adding to your meeting notes',
    posthogListProjects: 'Loading PostHog projects',
    posthogProjectStatus: 'Checking PostHog project',
    posthogListDashboards: 'Loading PostHog dashboards',
    posthogGetDashboard: 'Loading PostHog dashboard',
    posthogListInsights: 'Loading PostHog insights',
    posthogGetInsight: 'Loading PostHog insight',
    posthogAskAnalytics: 'Querying PostHog analytics',
    posthogValidateQuery: 'Validating PostHog query',
    posthogRunQuery: 'Running PostHog query',
    posthogListErrors: 'Checking PostHog errors',
    posthogGetError: 'Loading PostHog error',
    posthogWebAnalyticsDigest: 'Loading PostHog web analytics',
    posthogLlmCostSummary: 'Loading PostHog LLM costs',
    posthogSearchDocs: 'Searching PostHog docs',
    githubListRepositories: 'Listing GitHub repositories',
    githubSearchIssues: 'Searching GitHub issues',
    githubGetIssue: 'Loading GitHub issue',
    githubSearchPullRequests: 'Searching GitHub pull requests',
    githubGetPullRequest: 'Loading GitHub pull request',
    githubGetFile: 'Reading GitHub file',
    githubListWorkflowRuns: 'Listing GitHub Actions runs',
    githubProposeAction: 'Drafting a GitHub proposal',
    prepareImplementTask: 'Preparing implementation',
    searchNotion: 'Searching Notion',
    getNotionPage: 'Reading Notion page',
    getNotionDataSource: 'Loading Notion database schema',
    queryNotionDataSource: 'Querying Notion database',
    prepareCreateNotionPage: 'Drafting Notion page',
    prepareUpdateNotionPage: 'Drafting Notion update',
    gmailGetProfile: 'Checking Gmail account',
    gmailListLabels: 'Loading Gmail labels',
    gmailSearchMessages: 'Searching Gmail',
    gmailGetMessage: 'Reading email',
    gmailGetThread: 'Reading email thread',
    gmailGetAttachment: 'Reading email attachment',
    searchCompanyBrain: 'Searching company brain',
    getCompanyBrainSource: 'Reading company brain source',
    listCompanyBrainImports: 'Loading company brain imports',
    getCompanyBrainIngestionStatus: 'Checking company brain ingestion',
    prepareCompanyBrainIngestion: 'Preparing company brain import',
    prepareCompanyBrainCorrection: 'Preparing company brain correction',
    prepareCompanyBrainRemoval: 'Preparing company brain removal',
    webSearch: 'Searching the web',
    createArtifact: 'Creating your file',
    fetchWebPage: 'Reading web page',
    findPeople: 'Looking up people',
    lookupPerson: 'Looking up contact details',
    browserListTabs: 'Checking browser tabs',
    browserOpen: 'Opening page',
    browserSnapshot: 'Reading the page',
    browserRead: 'Reading the page',
    browserFill: 'Waiting for your review',
    browserClick: 'Clicking',
    browserScroll: 'Scrolling',
    browserWaitFor: 'Waiting for the page',
    browserWaitForUser: 'Waiting for you in the browser',
    connectChrome: 'Asking to connect Chrome',
    getProductInsights: 'Loading product insights',
    getBuildRecommendations: 'Generating build recommendations',
    requestDisambiguation: 'Waiting for your selection',
    resolveDisambiguationSelection: 'Applying your selection',
  };

  return labels[toolName] ?? `Running ${toolName}`;
}
