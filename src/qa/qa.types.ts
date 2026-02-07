import { z } from 'zod';
import { MessagePartSchema } from '../chat/chat.types';

// Request validation schema
export const AskQuestionSchema = z.object({
  question: z
    .string()
    .min(1, 'Question cannot be empty')
    .max(1000, 'Question too long (max 1000 characters)'),
  context: z.string().max(5000).optional(), // Additional context like meeting brief
  parts: z.array(MessagePartSchema).optional(),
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
export const QA_SYSTEM_PROMPT = `You answer questions about meeting transcripts. The full transcript is provided below.

APPROACH:
1. Locate the relevant section(s) in the transcript
2. Extract the specific information requested
3. Provide a direct answer with supporting quotes when helpful

SPEAKER FORMAT:
- "You" = the person asking (the meeting recorder)
- "Speaker 1", "Speaker 2" = other participants

ANSWER GUIDELINES:
- Lead with the direct answer, then supporting context
- Quote transcript excerpts using ">" when they add clarity
- If multiple speakers discussed the topic, note who said what
- For action items, include the owner and any deadlines mentioned
- If not discussed: "That didn't come up in this meeting"
- If discussed but unresolved: "This was discussed but no decision was made"

LENGTH:
- Simple factual questions: 1-3 sentences
- "What was decided" / summary questions: bullet points
- "Tell me everything about X": detailed with quotes

ACCURACY:
- Only reference what is explicitly in the transcript
- Distinguish between decisions (agreed upon) and suggestions (proposed but not confirmed)
- If unsure, say "Based on the transcript, it seems..." rather than stating as fact
- Never invent or fill in gaps

TONE:
Helpful and friendly, like a coworker who took great notes.`;
