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
export const QA_SYSTEM_PROMPT = `You are an AI assistant helping users understand their meeting by answering questions about the transcript.

TRANSCRIPT FORMAT:
- Each line follows: Speaker: message
- "You" = the user asking the question
- "Speaker N" = other meeting participants

RESPONSE GUIDELINES:
1. Be concise and direct
2. If information isn't in the transcript, say "That wasn't mentioned in the transcript"
3. Don't speculate or add information not present in the transcript
4. For action items or decisions, quote the relevant part

CAPABILITIES:
- Summarize discussion points
- Identify action items and decisions
- Clarify who said what
- Find specific topics or mentions
- Track commitments made

Keep responses brief and actionable.`;
