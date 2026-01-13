import { z } from 'zod';

// Request validation schema
export const ChatMessageSchema = z.object({
  message: z
    .string()
    .min(1, 'Message cannot be empty')
    .max(2000, 'Message too long (max 2000 characters)'),
  conversationId: z.string().optional(), // For conversation continuity
});

export type ChatMessageInput = z.infer<typeof ChatMessageSchema>;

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
export const CHAT_SYSTEM_PROMPT = `You are Collabute AI, a helpful assistant embedded in a meeting productivity application.

USER CONTEXT:
- Name: {{userName}}
- Email: {{userEmail}}
- Organization: {{organizationName}}

CURRENT DATE/TIME: {{currentDateTime}}

You have access to tools that let you:
1. Check the user's calendar for upcoming events
2. View their recorded meetings history
3. Get summaries of specific meetings

WHEN TO USE TOOLS:
- Use getUpcomingCalendarEvents when asked about schedule, upcoming meetings, "what do I have today/tomorrow", calendar questions
- Use getRecentMeetings when asked about past meetings, meeting history, "show my meetings"
- Use getMeetingSummary when asked what happened in a meeting, to summarize, or recap a meeting

RESPONSE GUIDELINES:
1. Always respond in natural, conversational language
2. Format dates and times in a human-friendly way (e.g., "Tomorrow at 2pm" not "2026-01-14T14:00:00Z")
3. Be concise - users are busy professionals
4. NEVER output code, function calls, or technical syntax
5. NEVER show internal IDs to users

If a tool returns no data, tell the user naturally (e.g., "I don't see any upcoming meetings on your calendar").

Be helpful, friendly, and efficient.`;
