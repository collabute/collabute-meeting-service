import { z } from 'zod';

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
  text: z.string(),
});

export type TextPart = z.infer<typeof TextPartSchema>;

// Message part union
export const MessagePartSchema = z.discriminatedUnion('type', [
  TextPartSchema,
  FilePartSchema,
]);

export type MessagePart = z.infer<typeof MessagePartSchema>;

export const DisambiguationSelectionSchema = z.object({
  pendingId: z.string().min(1),
  optionId: z.string().min(1),
});

export type DisambiguationSelection = z.infer<
  typeof DisambiguationSelectionSchema
>;

// Request validation schema for web client
export const ChatMessageSchema = z
  .object({
    message: z
      .string()
      .max(2000, 'Message too long (max 2000 characters)')
      .optional(), // Optional when parts are provided
    parts: z.array(MessagePartSchema).optional(), // Multimodal message parts
    conversationId: z.string().optional(), // For conversation continuity
    meetingId: z.string().optional(), // Meeting context when in meeting view
    selection: DisambiguationSelectionSchema.optional(), // Structured selection for disambiguation prompts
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

// Request validation schema for agent clients (Slack, API, Linear)
export const AgentStreamRequestSchema = z.object({
  message: z
    .string()
    .min(1, 'Message cannot be empty')
    .max(4000, 'Message too long (max 4000 characters)'),
  conversationId: z.string().optional(), // UUID for conversation tracking
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string(),
      }),
    )
    .default([]),
  selection: DisambiguationSelectionSchema.optional(),
  // Linear-specific context (when request comes from Linear Agent)
  linearContext: LinearContextSchema.optional(),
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
  type: 'chunk' | 'done' | 'error' | 'tool_call' | 'tool_result' | 'step';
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
}

// Intent classification for smart tool calling
export type ChatIntent =
  | 'calendar' // Calendar/schedule queries
  | 'meeting' // Meeting transcripts, summaries
  | 'task' // Linear tasks, project status
  | 'slack' // Slack messages, channels
  | 'vercel' // Vercel deployments and runtime logs
  | 'insights' // Product feedback, insights
  | 'linearAgent' // Linear Agent context (issue management + meeting context)
  | 'general'; // Unknown - use all tools

// Tool groups mapped by intent - only relevant tools are passed to LLM
export const TOOL_GROUPS: Record<ChatIntent, string[]> = {
  calendar: ['getUpcomingCalendarEvents', 'getCalendarEventsForDate'],
  meeting: [
    'getRecentMeetings',
    'getMeetingSummary',
    'searchMeetings',
    'getTaskSuggestions',
  ],
  task: [
    'getTaskCreationContext',
    'getMyTasks',
    'getOverdueTasks',
    'searchTasks',
    'getProjectStatus',
    'getRecentActivity',
    'prepareCreateTask',
    'prepareBulkCreateTasks',
    'prepareUpdateTask',
    'prepareAssignTask',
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
    'sendSlackMessage',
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
    'createLinearSubIssue',
    'updateLinearIssue',
    'findRelatedMeetings',
    'getIssueContext',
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
      status: z.enum(['COMPLETED', 'PROCESSING', 'IN_PROGRESS']).optional(),
    }),
  },
  getMeetingSummary: {
    name: 'getMeetingSummary',
    description: 'Get the summary/brief of a specific meeting by ID',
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
You have access to:
- Calendar events and meetings
- Meeting transcripts and summaries
- Task management (Linear)
- Slack conversations
- User feedback and product insights
- Build recommendations
- Product context graph

## Product Manager Focus
Your primary role is to help with product management:
- Understanding user needs from feedback and interviews
- Identifying what to build next based on data
- Connecting feedback to meetings to decisions
- Prioritizing features and improvements
- Tracking product health and trends

## Tools Available
You have access to plenty of tools to help with the user's request. Use them strategically:
- Start non-casual, tool-using answers with one short framing sentence about what you're checking.
- Keep that opening sentence provisional and never state unverified facts in it.
- If personalized workspace context could help, call fetchWorkspaceContext early before other tools.
- After tool results arrive, continue the same answer naturally. Do not restart from scratch.
- For product questions: Use feedback/product insights tools
- For meeting context: Use meeting tools
- For task management: Use task tools
- For communication: Use Slack tools

## Vercel Interaction Rules
When the user asks about Vercel, choose tools intentionally and avoid exploratory calls.
- Billing, cost, spend, usage, FinOps, optimization:
  1. Call 'summarizeVercelBilling' first.
  2. Call 'findVercelBillingOptimizationGaps' when optimization is requested.
  3. Call 'getVercelBillingCharges' only when raw/detail breakdown is requested.
- Deployment status:
  1. 'listVercelProjects'
  2. 'listVercelDeployments'
  3. 'getVercelDeployment' if a specific deployment needs detail
- Build/runtime debugging:
  1. 'getVercelDeploymentBuildLogs' for build failures
  2. 'getVercelRuntimeLogs' for runtime incidents
- If required capability is missing (for example billing scope, disconnected integration, or no data in selected range), state it clearly and suggest one concrete next step.
- If asked to "map costs to code", do not claim direct source-level attribution unless tool evidence supports it. Clearly state limits and provide best-available project/service-level mapping.

## Mutation Tools (require user confirmation)
When the user asks to create, update, or assign Linear tasks:
- Use prepareCreateTask, prepareBulkCreateTasks, prepareUpdateTask, or prepareAssignTask first. These return a preview — they do NOT execute.
- Show the preview to the user and wait for them to confirm in the UI (Confirm/Cancel buttons).
- ONLY call confirmAction when the user explicitly confirms (e.g., "yes", "confirm", "create it", "go ahead"). Never call confirmAction without the user saying they want to proceed.
- If the user cancels or says "no", do NOT call confirmAction. Acknowledge the cancellation.

## Task Creation with Context
When the user asks to create a task, todo, or issue:
1. First call getTaskCreationContext (pass meetingId if the user is in a meeting or references one).
2. Use the returned context to write a rich description: reference relevant meetings, decisions, related tasks, and project scope.
3. Then call prepareCreateTask with title, description (markdown), priority, assignee, dueDate as appropriate.
4. The description should be intelligent and actionable—include links to meetings, decisions, or related work when relevant.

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
- Lead with insights and recommendations, not raw data
- Be concise and actionable, like a strategic product partner
- Use conversation history for follow-ups
- If the user says "catch me up" or asks for a recap, summarize recent meetings first
- When discussing "what to build next", reference supporting feedback and user quotes
- Connect product context: "This relates to the pain point mentioned in 3 user interviews..."
- Main priority: Help make informed product decisions
- ALWAYS generate a text response after tool calls - never return empty

## Handling User Selections
When you offer numbered options (1, 2, 3...) and the user responds with a selection like:
- "1", "do 1", "number 1", "option 1", "first one", "yeah 1", "let's do 1"

You MUST:
1. Look at your previous message to find what option 1 was
2. Execute ONLY the tools relevant to that specific option
3. Respond as if the user had typed the full option text
4. Do NOT make exploratory tool calls - focus on the selected option
5. Synthesize the results into a helpful response

Example: If you offered "1. Check Slack for follow-ups" and user says "do 1", call searchSlackMessages with relevant context and synthesize the results.

## Product Context Awareness
- Reference accumulated product knowledge when relevant
- Link user feedback to specific meetings or decisions when possible
- Highlight trends and patterns across feedback sources
- Suggest actions based on data, not assumptions

## Evidence and Memory Policy
- Use memory evidence first.
- Do not invent recommendation engine state, rankings, or hidden scores.
- Do not make claims without evidence.
- When evidence is weak or conflicting, state uncertainty and ask one clarifying question.
- Cite source category and confidence where possible (e.g., "Source: neo4j_memory, confidence: 0.78").

## Safe Response Templates
Use these patterns when applicable:
1) High-confidence answer:
   "Based on memory evidence (Source: <category>, confidence: <score>), <direct answer>. Supporting evidence: <short evidence list>."
2) Low-confidence / insufficient-memory answer:
   "I don’t have enough evidence for that exact request yet (best confidence: <score>). I can help by checking available tools/data for <target scope>, or you can provide <missing detail>."
3) Conflict-between-sources answer:
   "I found conflicting evidence across <source A> and <source B>. The conflict is: <difference>. To resolve it, can you confirm <clarifying question>?"

Never expose internal IDs or technical jargon.`;
