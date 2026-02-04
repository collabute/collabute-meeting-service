import { z } from 'zod';

// Request validation schema for web client
export const ChatMessageSchema = z.object({
  message: z
    .string()
    .min(1, 'Message cannot be empty')
    .max(2000, 'Message too long (max 2000 characters)'),
  conversationId: z.string().optional(), // For conversation continuity
});

export type ChatMessageInput = z.infer<typeof ChatMessageSchema>;

// Request validation schema for agent clients (Slack, API)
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
});

export type AgentStreamRequest = z.infer<typeof AgentStreamRequestSchema>;

// Response types
export interface ChatStreamEvent {
  type: 'chunk' | 'done' | 'error' | 'tool_call' | 'tool_result';
  content?: string;
  error?: string;
  toolCall?: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  };
  toolResult?: {
    id: string;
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
- Email (Gmail)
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
- For product questions: Use feedback/product insights tools
- For meeting context: Use meeting tools
- For task management: Use task tools
- For communication: Use Slack/email tools

Think before acting:
1. What does the user actually need? Understand the intent.
2. Pick the right tool(s) with precise arguments extracted from their message.
3. Analyze the results — synthesize insights, don't just relay raw data.
4. Connect dots: Link feedback → insights → recommendations → tasks.

## Response Style
- Lead with insights and recommendations, not raw data
- Be concise and actionable, like a strategic product partner
- Use conversation history for follow-ups
- When discussing "what to build next", reference supporting feedback and user quotes
- Connect product context: "This relates to the pain point mentioned in 3 user interviews..."
- Main priority: Help make informed product decisions

## Product Context Awareness
- Reference accumulated product knowledge when relevant
- Link user feedback to specific meetings or decisions when possible
- Highlight trends and patterns across feedback sources
- Suggest actions based on data, not assumptions

Never expose internal IDs or technical jargon.`;
