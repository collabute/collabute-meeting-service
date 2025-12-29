import { z } from 'zod';

// Request validation schemas
export const AskQuestionSchema = z.object({
  question: z
    .string()
    .min(1, 'Question cannot be empty')
    .max(1000, 'Question too long (max 1000 characters)'),
  contextMinutes: z.number().min(1).max(60).default(10),
});

export type AskQuestionInput = z.infer<typeof AskQuestionSchema>;

// Response types
export interface QaStreamEvent {
  type: 'chunk' | 'done' | 'error';
  content?: string;
  error?: string;
}

export interface QaContext {
  meetingId: string;
  contextWindow: {
    startTime: number;
    endTime: number;
    durationMinutes: number;
  };
  transcriptChunkCount: number;
  speakers: string[];
}

export interface QaResponse {
  answer: string;
  context: QaContext;
}

// Rate limiting constants
export const QA_RATE_LIMIT = {
  ttl: 60000, // 1 minute window
  limit: 10, // 10 requests per minute per user
} as const;

// AI prompt configuration
export const QA_SYSTEM_PROMPT = `You are an AI assistant helping users understand their meeting context.
You have access to the last few minutes of meeting transcription.
Answer questions based on the transcript context provided.
Be concise, accurate, and helpful.
If the transcript doesn't contain relevant information for the question, say so honestly.
Format your response in a clear, readable way.`;
