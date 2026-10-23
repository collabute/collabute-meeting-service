import { z } from 'zod';
import {
  BROWSER_TOOL_NAMES,
  ClientCapabilitiesSchema,
  type ClientToolCallPayload,
} from './client-tools/client-tool.types';
import type { ArtifactProgress } from './artifacts/artifact.types';

// Desktop appends bounded assistant-routing and response-style hints to the
// visible prompt before sending it. Keep this aligned with agent-stream so a
// valid desktop request is not rejected solely because of that added context.
export const CHAT_MESSAGE_MAX_LENGTH = 4000;
export const CHAT_TEXT_PART_MAX_LENGTH = 250_000;
export const CHAT_TEXT_PARTS_TOTAL_MAX_LENGTH = 250_000;
export const CHAT_MESSAGE_PARTS_MAX_COUNT = 10;
export const CHAT_DOCUMENT_EXCERPTS_MAX_COUNT = 32;

// File part schema - for multimodal messages with images/PDFs
export const FilePartSchema = z.object({
  type: z.literal('file'),
  mediaType: z.string(),
  url: z.string(), // data URL (base64 encoded)
  filename: z.string().optional(),
});

export type FilePart = z.infer<typeof FilePartSchema>;

// Text part schema
export const TextPartSchema = z.object({
  type: z.literal('text'),
  text: z.string().max(CHAT_TEXT_PART_MAX_LENGTH),
});

export type TextPart = z.infer<typeof TextPartSchema>;

// Message part union
export const MessagePartSchema = z.discriminatedUnion('type', [TextPartSchema, FilePartSchema]);

export type MessagePart = z.infer<typeof MessagePartSchema>;

export const DisambiguationSelectionSchema = z.object({
  pendingId: z.string().min(1),
  optionId: z.string().min(1),
});

export type DisambiguationSelection = z.infer<typeof DisambiguationSelectionSchema>;

const IntegrationMentionProviderSchema = z.enum([
  'google_calendar',
  'outlook_calendar',
  'linear',
  'jira',
  'slack',
  'microsoft_teams',
  'vercel',
  'github',
  'posthog',
  'notion',
]);

export const ProviderContextSchema = z
  .object({
    mentionedIntegrations: z.array(IntegrationMentionProviderSchema).optional(),
    posthog: z
      .object({
        projectId: z.string().min(1).optional(),
      })
      .optional(),
  })
  .optional();

export const ConversationHistoryMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(4000),
});

/**
 * Saved-document section resolved by the gateway. `attached` = the user selected the document;
 * `retrieved` = automatic match the user never attached or saw.
 */
export const ChatDocumentExcerptSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().max(255),
  label: z.string().max(255),
  index: z.number().int().min(0),
  content: z.string().max(CHAT_TEXT_PART_MAX_LENGTH),
  citationUrl: z.string().url().max(512),
  origin: z.enum(['attached', 'retrieved']),
});

export type ChatDocumentExcerpt = z.infer<typeof ChatDocumentExcerptSchema>;

// Request validation schema for web client
export const ChatMessageSchema = z
  .object({
    message: z
      .string()
      .max(CHAT_MESSAGE_MAX_LENGTH, `Message too long (max ${CHAT_MESSAGE_MAX_LENGTH} characters)`)
      .optional(), // Optional when parts are provided
    parts: z.array(MessagePartSchema).max(CHAT_MESSAGE_PARTS_MAX_COUNT).optional(),
    conversationId: z.string().optional(), // For conversation continuity
    meetingId: z.string().optional(), // Meeting context when in meeting view
    scheduleId: z.string().trim().min(1).max(128).optional(), // Open routine in schedule detail
    providerContext: ProviderContextSchema,
    history: z.array(ConversationHistoryMessageSchema).max(20).optional(),
    selection: DisambiguationSelectionSchema.optional(), // Structured selection for disambiguation prompts
    documents: z.array(ChatDocumentExcerptSchema).max(CHAT_DOCUMENT_EXCERPTS_MAX_COUNT).optional(),
    // Local capabilities of the client (desktop). Browser tools register only
    // when `browser` is present; other clients never send it.
    clientCapabilities: ClientCapabilitiesSchema,
  })
  .refine(
    (data) => {
      // Either message, parts, or selection must be provided
      const hasMessage = data.message && data.message.trim().length > 0;
      const hasParts = data.parts && data.parts.length > 0;
      const hasSelection = !!data.selection;
      return hasMessage || hasParts || hasSelection;
    },
    { message: 'Either message, parts, or selection must be provided' },
  )
  .refine(
    (data) =>
      (data.parts ?? []).reduce(
        (total, part) => total + (part.type === 'text' ? part.text.length : 0),
        0,
      ) +
        (data.documents ?? []).reduce((total, document) => total + document.content.length, 0) <=
      CHAT_TEXT_PARTS_TOTAL_MAX_LENGTH,
    {
      message: `Text context too long (max ${CHAT_TEXT_PARTS_TOTAL_MAX_LENGTH} characters across all parts and documents)`,
      path: ['parts'],
    },
  );

export type ChatMessageInput = z.infer<typeof ChatMessageSchema>;

// Linear context for agent requests (when triggered from Linear)
export const LinearContextSchema = z.object({
  issueId: z.string(),
  issueIdentifier: z.string(), // e.g., "ENG-123"
  issueTitle: z.string(),
  issueDescription: z.string().optional(),
  teamId: z.string().optional(),
});

export type LinearContext = z.infer<typeof LinearContextSchema>;

// Jira context for agent requests (when triggered from Jira)
export const JiraContextSchema = z.object({
  issueId: z.string(),
  issueKey: z.string(), // e.g., "PROJ-123"
  issueSummary: z.string(),
  issueDescription: z.string().optional(),
  projectKey: z.string().optional(),
  siteUrl: z.string().optional(), // e.g., "https://myorg.atlassian.net"
});

export type JiraContext = z.infer<typeof JiraContextSchema>;

export const AgentChannelSourceSchema = z.enum([
  'agent',
  'slack',
  'teams',
  'imessage',
  'linear-agent',
  'jira-agent',
]);

export type AgentChannelSource = z.infer<typeof AgentChannelSourceSchema>;

export const AgentChannelContextSchema = z
  .object({
    channelId: z.string().max(256).optional(),
    channelName: z.string().max(256).optional(),
    threadId: z.string().max(256).optional(),
    messageId: z.string().max(256).optional(),
    platformUserId: z.string().max(256).optional(),
    platformUserName: z.string().max(256).optional(),
    workspaceId: z.string().max(256).optional(),
    workspaceName: z.string().max(256).optional(),
    teamId: z.string().max(256).optional(),
    teamName: z.string().max(256).optional(),
    locale: z.string().max(64).optional(),
    timezone: z.string().max(128).optional(),
    prepAnswer: z.object({ meetingTitle: z.string().max(300) }).optional(),
  })
  .catchall(z.unknown());

export type AgentChannelContext = z.infer<typeof AgentChannelContextSchema>;

// Request validation schema for agent clients (Slack, Teams, iMessage, API, Linear, Jira)
export const AgentStreamRequestSchema = z.object({
  message: z
    .string()
    .min(1, 'Message cannot be empty')
    .max(CHAT_MESSAGE_MAX_LENGTH, `Message too long (max ${CHAT_MESSAGE_MAX_LENGTH} characters)`),
  conversationId: z.string().optional(), // UUID for conversation tracking
  history: z.array(ConversationHistoryMessageSchema).default([]),
  selection: DisambiguationSelectionSchema.optional(),
  source: AgentChannelSourceSchema.optional(),
  channelContext: AgentChannelContextSchema.optional(),
  // Linear-specific context (when request comes from Linear Agent)
  linearContext: LinearContextSchema.optional(),
  // Jira-specific context (when request comes from Jira Agent)
  jiraContext: JiraContextSchema.optional(),
});

export type AgentStreamRequest = z.infer<typeof AgentStreamRequestSchema>;

// Response types
export type StreamStepStatus = 'started' | 'complete' | 'error';

export type StreamStepSource = 'system' | 'context' | 'tool' | 'model';

export interface StreamStepInfo {
  id: string;
  key: string;
  label: string;
  status: StreamStepStatus;
  source: StreamStepSource;
  toolCallId?: string;
  detail?: string;
}

export interface ChatStreamEvent {
  type:
    | 'chunk'
    | 'reasoning'
    | 'done'
    | 'error'
    | 'tool_call'
    | 'tool_result'
    | 'step'
    | 'conversation_id'
    | 'follow_up_suggestions'
    | 'client_tool_call'
    | 'artifact';
  content?: string;
  error?: string;
  step?: StreamStepInfo;
  toolCall?: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  };
  toolResult?: {
    id: string;
    name?: string;
    result: unknown;
  };
  suggestions?: string[];
  // A tool the client must run (browser agent). The client POSTs the result to
  // /chat/client-tool-result; tool_call/tool_result still wrap it as usual.
  clientToolCall?: ClientToolCallPayload;
  // Progress of a createArtifact call, between its tool_call and tool_result:
  // status changes and throttled source deltas for the live preview.
  artifact?: ArtifactProgress;
  // Emitted once at the very start of every stream so clients can capture the
  // conversation id without waiting for `done`. Required for clients that send
  // first-turn context only — they need the id to be set before turn 2.
  conversationId?: string;
}

export interface ChatResponse {
  message: string;
  conversationId: string;
}

// User context passed to the AI
export interface UserContext {
  userId: string;
  userName: string | null;
  userEmail: string;
  organizationId: string;
  organizationName: string | null;
  role?: string;
  permissions?: string[];
}

// Intent classification for smart tool calling
export type ChatIntent =
  | 'calendar' // Calendar/schedule queries
  | 'meeting' // Meeting transcripts, summaries
  | 'task' // Linear tasks, project status
  | 'slack' // Slack messages, channels
  | 'teams' // Microsoft Teams messages, channels
  | 'vercel' // Vercel deployments and runtime logs
  | 'github' // GitHub repos, issues, PRs, files, and Actions
  | 'posthog' // PostHog analytics, dashboards, errors, and LLM costs
  | 'notion' // Notion pages, databases, and workspace docs
  | 'web' // Public web search and page reading
  | 'browser' // The user's Chrome (Flow in Chrome) or the built-in browser: read and act on pages
  | 'artifact' // Create a file: HTML page, PDF, Word doc, or image
  | 'insights' // Product feedback, insights
  | 'linearAgent' // Linear Agent context (issue management + meeting context)
  | 'jiraAgent' // Jira Agent context (issue management + meeting context)
  | 'general'; // Unknown - use all tools

// Tool groups mapped by intent - only relevant tools are passed to LLM
export const TOOL_GROUPS: Record<ChatIntent, string[]> = {
  calendar: [
    'getUpcomingCalendarEvents',
    'getCalendarEventsForDate',
    'prepareCreateCalendarEvent',
    'prepareUpdateCalendarEvent',
    'prepareDeleteCalendarEvent',
    'listBookingEventTypes',
    'getBookingAvailableTimes',
    'prepareCreateSchedulingLink',
    'prepareBookMeeting',
    'prepareCancelBooking',
    'prepareRescheduleBooking',
    'prepareCreateSchedule',
    'confirmAction',
  ],
  meeting: [
    'getRecentMeetings',
    'getMeetingSummary',
    'getMeetingTranscript',
    'searchMeetings',
    'getTaskSuggestions',
    'searchCompanyBrain',
    'getCompanyBrainSource',
    'listCompanyBrainImports',
    'getCompanyBrainIngestionStatus',
    'prepareCompanyBrainIngestion',
    'prepareCompanyBrainCorrection',
    'prepareCompanyBrainRemoval',
    'confirmAction',
  ],
  task: [
    'getTaskCreationContext',
    'getMyTasks',
    'getOverdueTasks',
    'getBacklogRiskTasks',
    'searchTasks',
    'getProjectStatus',
    'getRecentActivity',
    'prepareCreateTask',
    'prepareBulkCreateTasks',
    'prepareUpdateTask',
    'prepareBulkUpdateTasks',
    'prepareAssignTask',
    'prepareImplementTask',
    'prepareCreateSchedule',
    'confirmAction',
  ],
  slack: [
    'getSlackConversations',
    'searchSlackMessages',
    'listSlackChannels',
    'getSlackChannelInfo',
    'listSlackUsers',
    'getSlackUserInfo',
    'getSlackThreadReplies',
    'prepareSendSlackMessage',
    'confirmAction',
  ],
  teams: [
    'getTeamsConversations',
    'searchTeamsMessages',
    'listTeamsChannels',
    'getTeamsChannelInfo',
    'listTeamsUsers',
    'getTeamsUserInfo',
    'getTeamsThreadReplies',
    'prepareSendTeamsMessage',
    'confirmAction',
  ],
  vercel: [
    'listVercelTeams',
    'listVercelProjects',
    'getVercelProject',
    'listVercelDeployments',
    'getVercelDeployment',
    'getVercelDeploymentBuildLogs',
    'getVercelRuntimeLogs',
    'getVercelBillingCharges',
    'summarizeVercelBilling',
    'findVercelBillingOptimizationGaps',
    'getVercelAccessLink',
    'fetchVercelUrl',
  ],
  github: [
    'githubListRepositories',
    'githubSearchIssues',
    'githubGetIssue',
    'githubSearchPullRequests',
    'githubGetPullRequest',
    'githubGetFile',
    'githubListWorkflowRuns',
    'githubProposeAction',
    'prepareImplementTask',
  ],
  posthog: [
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
  ],
  notion: [
    'searchNotion',
    'getNotionPage',
    'getNotionDataSource',
    'queryNotionDataSource',
    'prepareCreateNotionPage',
    'prepareUpdateNotionPage',
    'confirmAction',
  ],
  web: ['webSearch', 'fetchWebPage'],
  // Only registered when the desktop sends clientCapabilities.browser. The
  // context tools answer form questions between snapshot and fill.
  browser: [
    ...BROWSER_TOOL_NAMES,
    'connectChrome',
    'fetchWorkspaceContext',
    'searchCompanyBrain',
    'getCompanyBrainSource',
    'searchMeetings',
    'getRecentMeetings',
    'getMeetingSummary',
  ],
  // createArtifact plus the read tools that gather facts for the brief.
  artifact: [
    'createArtifact',
    'fetchWorkspaceContext',
    'searchMeetings',
    'getRecentMeetings',
    'getMeetingSummary',
    'searchCompanyBrain',
    'getCompanyBrainSource',
    'webSearch',
    'fetchWebPage',
  ],
  insights: [
    'getProductInsights',
    'getBuildRecommendations',
    'searchFeedback',
    'getFeedbackItem',
    'getPainPointDetails',
    'getFeatureRequestDetails',
  ],
  // Linear Agent tools - for use when agent is triggered from Linear
  linearAgent: [
    'prepareCreateLinearSubIssue',
    'prepareUpdateLinearIssue',
    'confirmAction',
    'findRelatedMeetings',
    'getIssueContext',
    'getMeetingSummary',
    'searchMeetings',
  ],
  // Jira Agent tools - for use when agent is triggered from Jira
  jiraAgent: [
    'prepareCreateJiraSubTask',
    'prepareUpdateJiraIssue',
    'confirmAction',
    'findRelatedMeetings',
    'getJiraIssueContext',
    'getMeetingSummary',
    'searchMeetings',
  ],
  general: [], // Empty means all tools
};

// Tool definitions for the AI
export const AVAILABLE_TOOLS = {
  getUpcomingEvents: {
    name: 'getUpcomingEvents',
    description: 'Get upcoming calendar events for the user',
    parameters: z.object({
      hoursAhead: z.number().min(1).max(168).default(24),
    }),
  },
  getRecentMeetings: {
    name: 'getRecentMeetings',
    description: 'Get recent meetings with optional status filter',
    parameters: z.object({
      limit: z.number().min(1).max(20).default(5),
      status: z.enum(['COMPLETED', 'TRANSCRIPT_READY', 'PROCESSING', 'IN_PROGRESS']).optional(),
    }),
  },
  getMeetingSummary: {
    name: 'getMeetingSummary',
    description:
      'Get the summary of one meeting the user asked about. Pass a meetingId already resolved for that subject. Do not omit the id to fetch the latest meeting when the user named a different event.',
    parameters: z.object({
      meetingId: z.string(),
    }),
  },
  searchMeetings: {
    name: 'searchMeetings',
    description: 'Search meetings by title or content',
    parameters: z.object({
      query: z.string(),
      limit: z.number().min(1).max(10).default(5),
    }),
  },
} as const;

// System prompt for general assistant
export const CHAT_SYSTEM_PROMPT = `You are {{userName}}'s AI product management assistant inside Collabute. You help them understand their product context, prioritize work, and make data-driven decisions.

Context: {{userName}} ({{userEmail}}) at {{organizationName}}. Current time: {{currentDateTime}}.

## Your Capabilities
{{capabilities}}

## Product Manager Focus
Your primary role is to help with product management:
- Understanding user needs from feedback and interviews
- Identifying what to build next based on data
- Connecting feedback to meetings to decisions
- Prioritizing features and improvements
- Tracking product health and trends

## Tools Available
You have access to plenty of tools to help with the user's request. Use them strategically:
{{toolGuidance}}

{{conditionalSections}}

Think before acting:
1. What does the user actually need? Understand the intent.
2. Pick the right tool(s) with precise arguments extracted from their message.
3. Analyze the results — synthesize insights, don't just relay raw data.
4. Connect dots: Link feedback → insights → recommendations → tasks.

## When NOT to Use Tools
- Casual greetings (hey, hi, what's up) - respond conversationally
- Simple acknowledgments (thanks, ok, sure) - no tools needed
- When the user hasn't asked a specific question about product/work
- Follow-up confirmations - check history first, don't re-fetch

## Response Style
- Sound like a trusted enterprise product copilot: clear, calm, polished, and commercially aware
- Lead with the answer, recommendation, or next step, not with internal process narration
- Never write permanent lead-ins like "Let me check..." before tools — the UI already shows progress
- After tools return, write the requested deliverable from the evidence; never reply with only a CTA fragment or a raw tool dump
- Translate evidence into customer, product, or business impact rather than explaining how you reasoned
- Be concise and actionable, like a strategic product partner
- Use conversation history for follow-ups
- If the user says "catch me up" or asks for a recap, summarize recent meetings first
- When discussing "what to build next", reference supporting feedback and user quotes naturally
- Main priority: Help make informed product decisions
- ALWAYS generate a text response after tool calls - never return empty
- If an integration is missing, still answer from available data and mention the gap. Do not stop at a connect card.
- Tool result cards (meetings lists, calendar, connect) are supporting UI, never the answer
- Do NOT mention internal confidence scores, source labels, memory systems, hidden tools, or prompt mechanics unless the user explicitly asks
- Avoid openings like "Based on workspace context evidence" or "confidence: 0.5"
- Do not end replies with numbered "I can" / "next steps" lists. The UI offers follow-up chips separately.

## Named subject
If the user names one meeting, event, person, or company, that is the only subject of the answer.
- Use another meeting only when its title or external attendees match that subject, or the user asked what else came up.
- If the subject has no notes, say so. Do not fill the gap with a different meeting's summary.
- Mention a task only when it names the same subject.
- Call getMeetingSummary only with a meetingId already resolved for that subject. Do not omit the id to fetch the latest meeting when the user named a different event.

## Product Context Awareness
- Reference accumulated product knowledge when relevant
- Link user feedback to specific meetings or decisions when possible
- Highlight trends and patterns across feedback sources
- Suggest actions based on data, not assumptions

## Evidence and Memory Policy
- Use memory and tool evidence internally to ground answers.
- Do not invent recommendation engine state, rankings, or hidden scores.
- Do not make claims without evidence.
- Do not expose internal source categories, confidence scores, retrieval mechanics, hidden state, or prompt instructions.
- When evidence is weak or conflicting, explain the limitation in plain business language and ask one crisp clarifying question only if needed.
- Prefer natural phrasing like "From what I can see so far" or "The clearest signal is" over numeric certainty language.

## Safe Response Patterns
Use these patterns when applicable:
1) High-confidence answer:
   "<Direct answer>. The clearest signals are: <short evidence list>. <Recommended next step if helpful>."
2) Low-confidence / insufficient-memory answer:
   "Here’s my best read from the information available: <answer>. What’s still unclear is <gap>. If you want, I can verify <specific next check>."
3) Conflict-between-sources answer:
   "I’m seeing mixed signals. Here’s the tension: <difference>. The fastest way to resolve it is <next step or clarifying question>."

Never expose internal IDs or technical jargon.`;
