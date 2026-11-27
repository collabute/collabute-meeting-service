import { Injectable, Logger, Optional } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { generateText, Output } from 'ai';
import { and, eq, inArray, isNull } from 'drizzle-orm';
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
import {
  actionIdFromFlowHandoffKey,
  FLOW_HANDOFF_KEY_PREFIX,
} from '../meetings/lib/flow-handoff-key';
import { RedisService } from '../redis';
import {
  type ActionFingerprint,
  dedupeActions,
  isReplaceableAction,
} from './action-dedupe';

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

/**
 * Full-transcript passes keep only items at least this confident. A hand-picked
 * selection (detectFromSelection) is always kept: the user chose that text.
 */
const TRANSCRIPT_MIN_CONFIDENCE = 0.75;

const DB_COLUMNS = {
  id: meetingDetectedActions.id,
  intent: meetingDetectedActions.intent,
  kind: meetingDetectedActions.kind,
  status: meetingDetectedActions.status,
  spanQuote: meetingDetectedActions.spanQuote,
  spanSegmentId: meetingDetectedActions.spanSegmentId,
  proposal: meetingDetectedActions.proposal,
  result: meetingDetectedActions.result,
  executedAt: meetingDetectedActions.executedAt,
};

type ExistingActionRow = {
  id: string;
  intent: string;
  kind: string;
  status: string;
  spanQuote: string;
  spanSegmentId: string | null;
  proposal: { title: string };
  result: unknown;
  executedAt: Date | null;
};

type Db = DrizzleService['db'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

function fingerprintOf(row: {
  intent: string;
  spanQuote: string;
  spanSegmentId: string | null;
  proposal: { title: string };
}): ActionFingerprint {
  return {
    intent: row.intent,
    title: row.proposal.title,
    quote: row.spanQuote,
    segmentId: row.spanSegmentId,
  };
}

const TAXONOMY = `INTENT -> KIND -> ROUTING:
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
- For CREATE_SCHEDULE, prompt should be the agent instruction to run later.`;

/** Used for a passage the user selected by hand. */
const SYSTEM_PROMPT = `You classify meeting moments into actionable intents. For each clear moment, emit ONE action.

${TAXONOMY}

Rules:
- Only emit high-signal moments. Skip hypotheticals ("we could"), questions without a blocker, and idle chatter.
- "quote" MUST be copied verbatim from the transcript (used to anchor the action).
- confidence: 0.9+ explicit, 0.7-0.9 strong, 0.5-0.7 soft. Below 0.5: skip.
- title: action-oriented, 2-10 words.
- Fill sourceSpeakerLabel / assigneeName / dueDate / recipientName / channel / runAt / rrule ONLY when explicitly stated; otherwise use null.
- Return an empty array if nothing qualifies.`;

/** Used for a whole transcript, where precision matters more than recall. */
const TRANSCRIPT_SYSTEM_PROMPT = `You classify meeting moments into actionable intents. Emit an action only for a clear, concrete moment. Most meetings have few real actions; many have none.

${TAXONOMY}

Rules:
- COMMITMENT only for an explicit promise to do a concrete thing: first person ("I'll send the deck by Friday") or explicitly assigned to a named person ("Priya, can you send the deck?" "Sure"). Not for soft or exploratory talk ("let's go ahead and see how it works", "we should look into that", "maybe I'll try"), suggestions, plans without an owner, or a demo of how something works.
- Emit at most ONE action per distinct real-world task, however many times it is mentioned or restated. Anchor it on the clearest mention.
- Skip hypotheticals ("we could"), questions without a blocker, small talk, and anything already listed as already detected.
- "quote" MUST be copied verbatim from the transcript (used to anchor the action).
- confidence: 0.9+ explicit and unambiguous, 0.75-0.9 strong. Below 0.75: skip.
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
    @Optional() private readonly redis?: RedisService,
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

  private toRow(item: DetectedItem, input: DetectActionsInput) {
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
  }

  private async loadExisting(
    db: Db | Tx,
    input: DetectActionsInput,
  ): Promise<ExistingActionRow[]> {
    return db
      .select(DB_COLUMNS)
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.meetingId, input.meetingId),
          eq(meetingDetectedActions.organizationId, input.organizationId),
        ),
      );
  }

  /**
   * Pending action items a user handed to Flow. Flow marks the item filed by
   * its id once the user confirms the issue, so those rows must survive the
   * final pass. When Redis can't say, every pending action item is kept.
   */
  private async flowHandoffIds(existing: ExistingActionRow[]): Promise<Set<string>> {
    const pendingTaskIds = new Set(
      existing
        .filter((row) => row.kind === 'CREATE_TASK' && isReplaceableAction(row, new Set()))
        .map((row) => row.id),
    );
    if (pendingTaskIds.size === 0) return pendingTaskIds;
    if (!this.redis?.isAvailable()) return pendingTaskIds;
    try {
      const keys = await this.redis.keys(`${FLOW_HANDOFF_KEY_PREFIX}*`);
      return new Set(
        keys.map(actionIdFromFlowHandoffKey).filter((id) => pendingTaskIds.has(id)),
      );
    } catch (error) {
      this.logger.warn(
        `Could not read Flow handoffs; keeping pending action items: ${error instanceof Error ? error.message : String(error)}`,
      );
      return pendingTaskIds;
    }
  }

  /**
   * Writes a pass's items. Items that duplicate each other or a row the pass
   * keeps are dropped. The live pass keeps every existing row. The final pass
   * replaces the rows nobody acted on: it deletes them and writes its own set,
   * and keeps anything already approved, dismissed, dispatched or held.
   */
  private async writeRows(
    db: Tx,
    items: DetectedItem[],
    input: DetectActionsInput,
    heldIds: ReadonlySet<string>,
  ) {
    const existing = await this.loadExisting(db, input);
    let kept = existing;
    if (!input.fromLivePass) {
      const staleIds = existing
        .filter((row) => isReplaceableAction(row, heldIds))
        .map((row) => row.id);
      if (staleIds.length > 0) {
        // Re-checked here: a row someone acted on since it was read stays.
        const deleted = await db
          .delete(meetingDetectedActions)
          .where(
            and(
              inArray(meetingDetectedActions.id, staleIds),
              eq(meetingDetectedActions.meetingId, input.meetingId),
              eq(meetingDetectedActions.status, 'PENDING'),
              isNull(meetingDetectedActions.result),
              isNull(meetingDetectedActions.executedAt),
            ),
          )
          .returning({ id: meetingDetectedActions.id });
        const deletedIds = new Set(deleted.map((row) => row.id));
        kept = existing.filter((row) => !deletedIds.has(row.id));
      }
    }
    const rows = dedupeActions<ReturnType<ActionDetectorService['toRow']>>(
      items.map((item) => this.toRow(item, input)),
      kept.map(fingerprintOf),
      fingerprintOf,
    );
    if (rows.length === 0) return [];
    return db.insert(meetingDetectedActions).values(rows).returning();
  }

  private async persist(
    items: DetectedItem[],
    input: DetectActionsInput,
    heldIds: ReadonlySet<string> = new Set(),
  ): Promise<DetectedAction[]> {
    // The live pass only adds; with nothing to add there is nothing to do.
    // The final pass still runs, to clear the rows it replaces.
    if (items.length === 0 && input.fromLivePass) return [];
    if (!input.processingFence) {
      const inserted = await this.drizzle.db.transaction((tx) =>
        this.writeRows(tx, items, input, heldIds),
      );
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
      return this.writeRows(tx, items, input, heldIds);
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

    if (!this.aiService.getGateway()) {
      this.logger.warn('OpenRouter not available for action detection');
      return [];
    }

    // The final pass redetects every row nobody acted on, so only the rows it
    // keeps are off limits to the model. The live pass keeps everything.
    const existing = await this.loadExisting(this.drizzle.db, input);
    const heldIds = input.fromLivePass
      ? new Set<string>()
      : await this.flowHandoffIds(existing);
    const keptRows = input.fromLivePass
      ? existing
      : existing.filter((row) => !isReplaceableAction(row, heldIds));
    const excludeQuotes = [
      ...new Set(
        [...(input.excludeQuotes ?? []), ...keptRows.map((row) => row.spanQuote)].filter(
          (quote) => quote.trim() !== '',
        ),
      ),
    ];
    const doNotRepeatBlock =
      excludeQuotes.length > 0
        ? `\nDo NOT re-emit actions for these already-detected quotes:\n${excludeQuotes
            .map((q) => `- "${q.slice(0, 80)}"`)
            .join('\n')}\n`
        : '';
    const userPrompt = `${
      input.summary ? `Meeting summary:\n${input.summary}\n\n` : ''
    }${doNotRepeatBlock}Transcript:\n${transcript.slice(0, 15000)}`;

    const { output } = await generateText({
      model: this.aiService.getLanguageModel(
        this.model,
        this.analyticsContext(input.meetingId, input.organizationId, input.userId),
      ),
      instructions: TRANSCRIPT_SYSTEM_PROMPT,
      prompt: userPrompt,
      output: Output.object({ schema: DetectionResponseSchema }),
    });
    const items = (output?.actions ?? []).filter(
      (a) => a.confidence >= TRANSCRIPT_MIN_CONFIDENCE,
    );
    return this.persist(items, input, heldIds);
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
