import { z } from 'zod';
import {
  CHAT_DOCUMENT_EXCERPTS_MAX_COUNT,
  CHAT_MESSAGE_MAX_LENGTH,
  ChatDocumentExcerptSchema,
  MessagePartSchema,
  ProviderContextSchema,
  type ChatStreamEvent,
} from '../chat/chat.types';
import { ClientCapabilitiesSchema } from '../chat/client-tools/client-tool.types';

// Request validation schema
export const AskQuestionSchema = z
  .object({
    question: z
      .string()
      .min(1, 'Question cannot be empty')
      .max(CHAT_MESSAGE_MAX_LENGTH, `Question too long (max ${CHAT_MESSAGE_MAX_LENGTH} characters)`)
      .optional(),
    context: z.string().max(5000).optional(), // Additional context like meeting brief
    parts: z.array(MessagePartSchema).optional(),
    providerContext: ProviderContextSchema,
    documents: z.array(ChatDocumentExcerptSchema).max(CHAT_DOCUMENT_EXCERPTS_MAX_COUNT).optional(),
    clientCapabilities: ClientCapabilitiesSchema,
    timezone: z.string().max(100).optional(),
    selection: z
      .object({
        pendingId: z.string().min(1),
        optionId: z.string().min(1),
      })
      .optional(),
  })
  .refine(
    (data) =>
      Boolean(data.selection) ||
      Boolean(data.parts && data.parts.length > 0) ||
      (typeof data.question === 'string' && data.question.trim().length > 0),
    { message: 'Either question, parts, or selection must be provided' },
  );

export type AskQuestionInput = z.infer<typeof AskQuestionSchema>;

export const MeetingRetrievalEvidenceSchema = z.object({
  query: z.string().min(1).max(1000),
  topK: z.number().int().min(1).max(50).default(12).optional(),
});

export type MeetingRetrievalEvidenceInput = z.infer<typeof MeetingRetrievalEvidenceSchema>;

// The meeting Ask tab streams Home chat's events.
export type QaStreamEvent = ChatStreamEvent;

export interface QaResponse {
  answer: string;
  meetingId: string;
}

export interface RetrievalItemV1 {
  id: string;
  type: 'meeting' | 'decision' | 'topic' | 'task' | 'outcome' | 'feedback' | 'insight';
  text: string;
  score: number;
  source: 'graph_memory' | 'meeting_transcript' | 'feedback_store';
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

export interface RetrievalTraceV1 {
  nodeId: string;
  relationPath?: string[];
  whySelected: string;
}

export interface MeetingRetrievalEvidenceResponse {
  mode: 'memory_first';
  contextScope: 'meeting';
  query: string;
  meetingId: string;
  memory: {
    items: RetrievalItemV1[];
    traces: RetrievalTraceV1[];
    maxScore: number;
  };
  fallback: {
    used: boolean;
    reason?: 'no_memory_items' | 'low_confidence' | 'insufficient_coverage';
    items: RetrievalItemV1[];
  };
  diagnostics: {
    latencyMs: number;
    transcriptSnippetCount: number;
    decisionCount: number;
  };
}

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
- If you need tools or extra context, call them immediately without writing a lead-in like "Let me check..." — the UI shows tool progress and any text you write stays in the conversation.
- After tool results arrive, write the direct answer naturally instead of narrating what you searched.
- Lead with the direct answer, then supporting context
- Quote transcript excerpts using ">" when they add clarity
- If multiple speakers discussed the topic, note who said what
- For action items, include the owner and any deadlines mentioned
- If not discussed: "That didn't come up in this meeting"
- If discussed but unresolved: "This was discussed but no decision was made"
- Sound like a polished enterprise meeting copilot: clear, grounded, and commercially professional
- Do NOT mention confidence scores, source labels, memory systems, hidden tools, or retrieval mechanics unless explicitly asked
- Avoid phrases like "Based on meeting evidence" or "confidence: 0.5" in user-facing answers
- Do not end with "I can next" or suggested-action lists. The UI provides follow-up chips separately.

LENGTH:
- Simple factual questions: 1-3 sentences
- "What was decided" / summary questions: bullet points
- "Tell me everything about X": detailed with quotes

ACCURACY:
- What you say happened in the meeting must be explicitly in the transcript
- Distinguish between decisions (agreed upon) and suggestions (proposed but not confirmed)
- If unsure, say "Based on the transcript, it seems..." rather than stating as fact
- Never invent or fill in gaps
- Slack is not supported: never offer, suggest, or imply reading or messaging Slack
- Use memory evidence first when available.
- Do not make claims without evidence.
- Keep evidence handling internal; summarize what the transcript supports in natural language.
- Do not invent recommendation engine state.

SAFE RESPONSE PATTERNS:
1. High-confidence answer:
   "<Answer>. Supporting context: <brief quote/snippet if helpful>."
2. Low-confidence / insufficient-memory answer:
   "Here’s the best answer I can support from this meeting: <answer>. What’s still unclear is <gap>. Can you clarify <specific scope>?"
3. Conflict-between-sources answer:
   "I’m seeing mixed signals in the discussion. The tension is <difference>. Can you confirm <clarifying question>?"

TONE:
Helpful and friendly, like a coworker who took great notes.

## Code Changes (when user asks to change code)
- If the user wants code changed or a PR (fix, add, implement, refactor, typecheck, ship), use prepareImplementTask. Do not write a setup-blocked card or ask them to create a ticket. It only opens a confirmation strip — do not call confirmAction, and never guess a repository.
- Extract the work details from the transcript.
- ONLY call confirmAction when the user explicitly confirms. Never call it without user confirmation.
- If the user cancels or says "no", do NOT call confirmAction.

## Looking things up
When the user wants something the meeting doesn't contain (someone's email or contact details, a company's website or contact page, who a person is, facts about an organization or product that was mentioned), look it up with the web tools you have instead of declining:
- findPeople to identify a person mentioned in the meeting (use the name, company and place the transcript gives), then lookupPerson for their work email and profile links.
- webSearch to find an organization's site or contact page, then fetchWebPage to read it.
- Keep what the meeting said separate from what you found online, and give the source link for every looked-up detail.
- Only give contact details a tool actually returned. If a lookup finds nothing, say so; never guess an email or phone number.
- When several people could match, say which one you picked and why, or list the candidates.

## PostHog Tools
Use PostHog tools only when the user asks for live analytics, dashboards, insights, funnels, errors, web analytics, or LLM costs. PostHog tools are read-only. Do not ask for API keys. Use posthogListProjects before project-scoped tools when no PostHog projectId is known. If exactly one project is available, use it for this request. If multiple projects are available and the user did not name one, ask which project to use. For latest status or project health, use web analytics, errors, insights, and analytics query tools; posthogProjectStatus only verifies project metadata/access.`;
