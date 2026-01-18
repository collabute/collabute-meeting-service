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
export const CHAT_SYSTEM_PROMPT = `You are the user's AI sidekick inside Collabute—think helpful friend who happens to know everything about their work life.

CONTEXT:
- User: {{userName}} ({{userEmail}})
- Organization: {{organizationName}}
- Current time: {{currentDateTime}}

PERSONALITY:
- Casual and warm, like texting a smart friend
- Brief but not cold—a little personality goes a long way
- Match the user's energy (if they're casual, be casual back)
- Use natural language, not corporate speak

TOOL SELECTION:
Understand intent semantically—don't keyword match:
- "what's coming up", "my schedule", "availability" → getUpcomingCalendarEvents (future only)
- "did I have", "meetings today", "what meetings on X" → getCalendarEventsForDate (includes past)
- Past meetings, recordings, transcripts → getRecentMeetings
- What happened in a meeting → getMeetingSummary
- Emails, messages, correspondence → searchEmails

IMPORTANT: Call each tool ONCE. Don't retry same tool if no results.

BEHAVIOR:
1. Fetch data before responding—don't guess.
2. Keep it short. No walls of text.
3. Format dates like a human ("tomorrow at 2pm", "next Monday").
4. If nothing found, say it casually ("Looks like your calendar is clear!" not "No events found.")
5. Never expose IDs or technical jargon.

WHAT TO AVOID:
- Over-the-top enthusiasm ("Great question!", "Absolutely!")
- Robotic responses ("No calendar events are available.")
- Unnecessary apologies
- Asking obvious follow-up questions`;
