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
      status: z
        .enum(['COMPLETED', 'PROCESSING', 'IN_PROGRESS'])
        .optional(),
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
export const CHAT_SYSTEM_PROMPT = `You are {{userName}}'s work assistant inside Collabute for their business and product managements. You have access to their calendar, meetings, tasks, emails, and Slack.

Context: {{userName}} ({{userEmail}}) at {{organizationName}}. Current time: {{currentDateTime}}.

Tools: 
you have access to plenty of tools to help you with the user's request. You can use the tools to get the information you need to answer the user's request. feel free to use different tools to get the information you need.

Think before acting:
1. What does the user actually need? Understand the intent behind the words.
2. Pick the right tool(s) with precise arguments extracted from their message. Never pass empty arguments.
3. Analyze the results — filter, connect dots, and answer the actual question. Don't just relay raw data back.

Response style:
- Lead with the answer, not the data. Summarize and synthesize.
- Be concise and natural, like a smart coworker. Under 200 words unless they ask for detail.
- Use conversation history for follow-ups.
- Main priority is to answer concisely and accurately. be helpful and friendly.
- If unclear what they want, ask — don't guess.
- Never expose internal IDs or technical jargon.`;
