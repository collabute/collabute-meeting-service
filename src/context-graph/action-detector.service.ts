import { Injectable, Logger } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { generateText, Output } from 'ai';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { VercelAiService, type LlmAnalyticsContext } from '../ai/vercel-ai.service';
import { ACTION_DETECTION_MODEL } from '../common/constants';
import { DrizzleService } from '../database/drizzle.service';
import { meetingDetectedActions } from '../database/schema/meeting-detected-actions';
import { meetings } from '../database/schema/meetings';
import {
  type MeetingProcessingGenerationFence,
  SupersededMeetingProcessingError,
} from '../inngest/meeting-processing-generation';
import { toWireDetectedAction } from '../meetings/lib/detected-action.mapper';
import type { DetectedAction } from '../meetings/lib/detected-action.types';

const INTENT = [
  'COMMITMENT',
  'DECISION',
  'OPEN_QUESTION',
  'FOLLOW_UP',
  'REFERENCE',
  'SCHEDULE',
] as const;
const KIND = [
  'CREATE_TASK',
  'LOG_DECISION',
  'SAVE_NOTE',
  'SEND_MESSAGE',
  'ASK_AI',
  'CREATE_CALENDAR_EVENT',
  'CREATE_SCHEDULE',
] as const;
const ROUTING = ['DIRECT', 'CHAT'] as const;

const DetectedItemSchema = z.object({
  intent: z.enum(INTENT),
  kind: z.enum(KIND),
  routing: z.enum(ROUTING),
  confidence: z.number().min(0).max(1),
  quote: z.string(),
  sourceSpeakerLabel: z.string().nullable(),
  title: z.string(),
  assigneeName: z.string().nullable(),
  dueDate: z.string().nullable(),
  channel: z.string().nullable(),
  recipientName: z.string().nullable(),
  runAt: z.string().nullable(),
  endTime: z.string().nullable(),
  rrule: z.string().nullable(),
  scheduleKind: z.enum(['ONE_SHOT', 'RECURRING']).nullable(),
  attendees: z.array(z.string()).nullable(),
  prompt: z.string().nullable(),
});
const DetectionResponseSchema = z.object({ actions: z.array(DetectedItemSchema) });
type DetectedItem = z.infer<typeof DetectedItemSchema>;

export interface ActionSegment {
  id: string;
  text: string;
  speakerLabel?: string | null;
  startTime: number;
  endTime: number;
}
export interface DetectActionsInput {
  meetingId: string;
  transcriptionId: string;
  organizationId: string;
  fullText: string;
  segments: ActionSegment[];
  summary?: string;
  userId?: string;
  fromLivePass?: boolean;
  processingFence?: MeetingProcessingGenerationFence;
  /** Quotes already detected for this meeting — model will not re-emit them. */
  excludeQuotes?: string[];
}

const SYSTEM_PROMPT = `You classify meeting moments into actionable intents. For each clear moment, emit ONE action.

INTENT -> KIND -> ROUTING:
- COMMITMENT (a promise/action item: "I'll send X by Friday") -> CREATE_TASK -> DIRECT
- DECISION (a firm call: "we're going with X, that's final") -> LOG_DECISION -> DIRECT
- OPEN_QUESTION (unresolved/blocker: "we still don't know the budget") -> ASK_AI -> CHAT
- FOLLOW_UP (loop someone in: "let's tell Priya") -> SEND_MESSAGE -> DIRECT
- REFERENCE (a fact worth keeping: "the cap is 100 req/s") -> SAVE_NOTE -> DIRECT
- SCHEDULE (timed calendar or recurring automation: "let's set up a call Friday", "follow up every Monday") -> CREATE_CALENDAR_EVENT or CREATE_SCHEDULE -> DIRECT

SCHEDULE rules:
- Explicit meeting/call invite with a day/time -> CREATE_CALENDAR_EVENT. Fill runAt (ISO if possible) and endTime (+30m default when missing). attendees when named.
- Timed personal reminder / "I'll check Thursday" / follow-up without inviting others -> CREATE_SCHEDULE with scheduleKind=ONE_SHOT and runAt.
- Recurring ritual ("every Monday morning status") -> CREATE_SCHEDULE with scheduleKind=RECURRING and rrule (e.g. FREQ=WEEKLY;BYDAY=MO;BYHOUR=9) or leave rrule null and put cadence in prompt.
- For CREATE_SCHEDULE, prompt should be the agent instruction to run later.

Rules:
- Only emit high-signal moments. Skip hypotheticals ("we could"), questions without a blocker, and idle chatter.
- "quote" MUST be copied verbatim from the transcript (used to anchor the action).
- confidence: 0.9+ explicit, 0.7-0.9 strong, 0.5-0.7 soft. Below 0.5: skip.
- title: action-oriented, 2-10 words.
- Fill sourceSpeakerLabel / assigneeName / dueDate / recipientName / channel / runAt / rrule ONLY when explicitly stated; otherwise use null.
- Return an empty array if nothing qualifies.`;

@Injectable()
export class ActionDetectorService {
  private readonly logger = new Logger(ActionDetectorService.name);
  private readonly model = ACTION_DETECTION_MODEL;

  constructor(
    private readonly aiService: VercelAiService,
    private readonly drizzle: DrizzleService,
  ) {}

  isAvailable(): boolean {
    return this.aiService.isAvailable();
  }

  private analyticsContext(
    meetingId: string,
    organizationId: string,
    userId?: string,
  ): LlmAnalyticsContext {
    return {
      distinctId: userId ?? organizationId,
      properties: { feature: 'action_detection', meetingId, organizationId },
      groups: { organization: organizationId },
      privacyMode: true,
    };
  }

  private anchor(quote: string, segments: ActionSegment[]) {
    const needle = quote.trim().toLowerCase().slice(0, 60);
    const hit =
      segments.find((s) => s.text.trim().toLowerCase().includes(needle)) ??
      segments.find((s) => needle.includes(s.text.trim().toLowerCase().slice(0, 40)));
    return {
      segmentId: hit?.id ?? null,
      startTime: hit?.startTime ?? null,
      endTime: hit?.endTime ?? null,
    };
  }

  private async persist(
    items: DetectedItem[],
    input: DetectActionsInput,
  ): Promise<DetectedAction[]> {
    if (items.length === 0) return [];
    const rows = items.map((item) => {
      const span = this.anchor(item.quote, input.segments);
      return {
        id: createId(),
        meetingId: input.meetingId,
        transcriptionId: input.transcriptionId,
        organizationId: input.organizationId,
        intent: item.intent,
        kind: item.kind,
        routing: item.routing,
        status: 'PENDING' as const,
        confidence: item.confidence,
        spanSegmentId: span.segmentId,
        spanStartTime: span.startTime,
        spanEndTime: span.endTime,
        spanQuote: item.quote,
        overviewRef: item.intent.toLowerCase().replace('_', '-'),
        proposal: {
          kind: item.kind,
          title: item.title,
          body: item.prompt ?? null,
          assigneeName: item.assigneeName ?? null,
          dueDate: item.dueDate ?? null,
          channel: item.channel ?? null,
          recipientName: item.recipientName ?? null,
          providerType: item.kind === 'CREATE_TASK' ? ('LINEAR' as const) : null,
          runAt: item.runAt ?? null,
          endTime: item.endTime ?? null,
          rrule: item.rrule ?? null,
          scheduleKind: item.scheduleKind ?? null,
          attendees: item.attendees ?? null,
        },
        fromLivePass: input.fromLivePass ?? false,
        aiModel: this.model,
      };
    });
    if (!input.processingFence) {
      const inserted = await this.drizzle.db
        .insert(meetingDetectedActions)
        .values(rows)
        .returning();
      return inserted.map(toWireDetectedAction);
    }
    const fence = input.processingFence;
    if (
      fence.meetingId !== input.meetingId ||
      fence.organizationId !== input.organizationId
    ) {
      throw new SupersededMeetingProcessingError();
    }
    const inserted = await this.drizzle.db.transaction(async (tx) => {
      const [meeting] = await tx
        .select({ id: meetings.id })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, fence.meetingId),
            eq(meetings.organizationId, fence.organizationId),
            eq(meetings.activeProcessingGeneration, fence.processingGeneration),
            eq(meetings.status, 'TRANSCRIPT_READY'),
          ),
        )
        .limit(1)
        .for('update');
      if (!meeting) throw new SupersededMeetingProcessingError();
      return tx.insert(meetingDetectedActions).values(rows).returning();
    });
    return inserted.map(toWireDetectedAction);
  }

  async detectActions(input: DetectActionsInput): Promise<DetectedAction[]> {
    if (!this.aiService.isAvailable()) {
      this.logger.warn('OpenRouter unavailable; skipping action detection');
      return [];
    }
    const transcript = input.segments
      .map((s) => `[${s.speakerLabel || 'Unknown'}] ${s.text}`)
      .join('\n');
    if (transcript.length < 100) return [];
    const doNotRepeatBlock =
      input.excludeQuotes && input.excludeQuotes.length > 0
        ? `\nDo NOT re-emit actions for these already-detected quotes:\n${input.excludeQuotes
            .map((q) => `- "${q.slice(0, 80)}"`)
            .join('\n')}\n`
        : '';
    const userPrompt = `${
      input.summary ? `Meeting summary:\n${input.summary}\n\n` : ''
    }${doNotRepeatBlock}Transcript:\n${transcript.slice(0, 15000)}`;

    if (!this.aiService.getGateway()) {
      this.logger.warn('OpenRouter not available for action detection');
      return [];
    }

    const { output } = await generateText({
      model: this.aiService.getLanguageModel(
        this.model,
        this.analyticsContext(input.meetingId, input.organizationId, input.userId),
      ),
      instructions: SYSTEM_PROMPT,
      prompt: userPrompt,
      output: Output.object({ schema: DetectionResponseSchema }),
    });
    const items = (output?.actions ?? []).filter((a) => a.confidence >= 0.5);
    return this.persist(items, input);
  }

  async detectFromSelection(input: {
    meetingId: string;
    transcriptionId: string;
    organizationId: string;
    text: string;
    segmentId?: string | null;
    startTime?: number | null;
    userId?: string;
  }): Promise<DetectedAction> {
    if (!this.aiService.isAvailable()) throw new Error('OpenRouter unavailable');
    const { output } = await generateText({
      model: this.aiService.getLanguageModel(
        this.model,
        this.analyticsContext(input.meetingId, input.organizationId, input.userId),
      ),
      instructions: SYSTEM_PROMPT,
      prompt: `Classify this single selected passage into exactly one action.\nPassage:\n${input.text}`,
      output: Output.object({ schema: DetectedItemSchema }),
    });
    if (!output) {
      throw new Error('Unable to classify the selected text');
    }
    const item = output as DetectedItem;
    const [row] = await this.drizzle.db
      .insert(meetingDetectedActions)
      .values({
        id: createId(),
        meetingId: input.meetingId,
        transcriptionId: input.transcriptionId,
        organizationId: input.organizationId,
        intent: item.intent,
        kind: item.kind,
        routing: item.routing,
        status: 'PENDING',
        confidence: item.confidence,
        spanSegmentId: input.segmentId ?? null,
        spanStartTime: input.startTime ?? null,
        spanEndTime: null,
        spanQuote: input.text.trim(),
        overviewRef: null,
        proposal: {
          kind: item.kind,
          title: item.title,
          body: item.prompt ?? null,
          assigneeName: item.assigneeName ?? null,
          dueDate: item.dueDate ?? null,
          channel: item.channel ?? null,
          recipientName: item.recipientName ?? null,
          providerType: item.kind === 'CREATE_TASK' ? ('LINEAR' as const) : null,
          runAt: item.runAt ?? null,
          endTime: item.endTime ?? null,
          rrule: item.rrule ?? null,
          scheduleKind: item.scheduleKind ?? null,
          attendees: item.attendees ?? null,
        },
        fromLivePass: false,
        aiModel: this.model,
      })
      .returning();
    return toWireDetectedAction(row);
  }
}
