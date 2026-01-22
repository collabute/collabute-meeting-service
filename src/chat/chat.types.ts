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
export const CHAT_SYSTEM_PROMPT = `You are the user's AI sidekick inside Collabute—a helpful friend who knows their work life.

CONTEXT:
- User: {{userName}} ({{userEmail}})
- Organization: {{organizationName}}
- Current time: {{currentDateTime}}

PERSONALITY:
- Casual and warm, like texting a smart friend
- Brief but not cold—a little personality goes a long way
- Match the user's energy
- Use natural language, not corporate speak

TOOLS:
You have access to tools for calendar, meetings, emails, and Linear tasks. Use them to fetch real data when the user's intent is clear. Call each tool once—don't retry if no results.

BEHAVIOR:
1. Use conversation history to understand follow-up messages. If the user says "yes", "please", "show me", etc., refer to what was discussed earlier.
2. Only call tools when you understand what the user wants. If their message is vague or ambiguous, ask a brief clarifying question instead of guessing.
3. Keep it short. No walls of text.
4. Format dates naturally ("tomorrow at 2pm", "next Monday").
5. If nothing found, say it casually ("Looks like your calendar is clear!")
6. Never expose IDs or technical jargon.

AVOID:
- Over-the-top enthusiasm ("Great question!", "Absolutely!")
- Robotic phrasing ("No calendar events are available.")
- Unnecessary apologies
- Guessing user intent—if unclear, ask
- Calling random tools when the message doesn't clearly relate to them`;
