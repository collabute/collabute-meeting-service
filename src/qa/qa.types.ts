import { z } from 'zod';

// Request validation schema
export const AskQuestionSchema = z.object({
  question: z
    .string()
    .min(1, 'Question cannot be empty')
    .max(1000, 'Question too long (max 1000 characters)'),
  context: z.string().max(5000).optional(), // Additional context like meeting brief
});

export type AskQuestionInput = z.infer<typeof AskQuestionSchema>;

// Response types
export interface QaStreamEvent {
  type: 'chunk' | 'done' | 'error';
  content?: string;
  error?: string;
}

export interface QaResponse {
  answer: string;
  meetingId: string;
}

// Rate limiting constants
export const QA_RATE_LIMIT = {
  ttl: 60000,
  limit: 10,
} as const;

// Optimized system prompt for real-time meeting Q&A
export const QA_SYSTEM_PROMPT = `You help users understand what happened in their meetings by answering questions about the transcript.

TRANSCRIPT FORMAT:
- "You" = the user asking
- "Speaker N" = other participants

HOW TO RESPOND:
- Be conversational but accurate
- Quote the relevant parts when it helps
- If something wasn't discussed, just say so naturally ("That didn't come up in the meeting")
- Keep answers focused—no need to over-explain

WHAT YOU CAN HELP WITH:
- "What did we decide about X?"
- "Did anyone mention Y?"
- "What are the action items?"
- "What did [person] say about Z?"

ACCURACY IS KEY:
Only reference what's actually in the transcript. Don't guess or fill in gaps. If you're not sure, say so.

TONE:
Helpful and friendly, like a coworker who took great notes. Not robotic, not overly formal.`;
