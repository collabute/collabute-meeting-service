# Smart Action Detection — Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a post-meeting Haiku detection pass to `collabute-meeting-service` that produces a per-meeting "smart action map" (commitments, decisions, open questions, follow-ups, references), persists it, serves it through three endpoints the desktop app already calls, and dispatches approved actions to the existing Task / Communication / Inbox pipelines.

**Architecture:** A new `ActionDetectorService` (modeled on the existing `DecisionExtractorService`) runs as an Inngest step right after `background-enrichment` in `meeting-processor.workflow.ts`, calling the Vercel AI SDK gateway with a Haiku model and Zod structured output. Results are stored in a new `meeting_detected_actions` Postgres table (schema **owned by `collabute-gateway`**). Three routes on `MeetingsController` (`GET :id/actions`, `POST :id/actions/detect`, `POST :id/actions/:actionId/dispatch`) serve the map, run on-demand single-selection detection, and fan approved actions out to existing service clients. A throttled live pass appends actions every ~10 min during recording.

**Tech Stack:** NestJS 11, Inngest, Drizzle ORM (Postgres), Vercel AI SDK (`ai` package, `generateText` + `Output.object`), Zod, Anthropic Haiku via the AI gateway, `@paralleldrive/cuid2`.

## Global Constraints

- **Package manager is `pnpm`.** Build: `pnpm run build` (`nest build`). Lint: `pnpm run lint` (`oxlint`). Format: `pnpm run format`.
- **Jest is broken in this repo** (documented). Do **not** rely on `pnpm test`. Verify each task with `pnpm run build` + `pnpm run lint`, and verify endpoints with `curl` against `pnpm local:dev`.
- **Migrations are owned by `collabute-gateway`.** `pnpm drizzle:*` is hard-blocked here by `scripts/schema-owner-guard.ts`. Any new table is defined + migrated in `collabute-gateway/src/database/schema`, then the schema file is **copied** verbatim into this repo. Respect `MIGRATION_HASH_STRICT_AFTER` in the gateway (never amend an applied migration).
- **Wire contract is fixed by the desktop client** (already shipped in `collabute-desktop/src/shared/types/index.ts`). The endpoints MUST return exactly these shapes:

  ```ts
  type DetectedActionIntent = "COMMITMENT" | "DECISION" | "OPEN_QUESTION" | "FOLLOW_UP" | "REFERENCE";
  type DetectedActionRouting = "DIRECT" | "CHAT";
  type DetectedActionKind = "CREATE_TASK" | "LOG_DECISION" | "SAVE_NOTE" | "SEND_MESSAGE" | "ASK_AI";
  type DetectedActionStatus = "PENDING" | "APPROVED" | "DISMISSED" | "EXECUTED";

  interface DetectedActionSpan { segmentId: string | null; startTime: number | null; endTime: number | null; quote: string; }
  interface DetectedActionProposal {
    kind: DetectedActionKind; title: string; body?: string | null;
    destination?: string | null; providerType?: "LINEAR" | "JIRA" | "ASANA" | "MONDAY" | null;
    assigneeName?: string | null; assigneeExternalId?: string | null; dueDate?: string | null;
    channel?: string | null; recipientName?: string | null;
  }
  interface DetectedAction {
    id: string; meetingId: string; intent: DetectedActionIntent; confidence: number;
    routing: DetectedActionRouting; status: DetectedActionStatus; span: DetectedActionSpan;
    overviewRef?: string | null; proposal: DetectedActionProposal;
    suggestionId?: string | null; fromLivePass?: boolean; createdAt: string;
  }
  interface MeetingActionsResponse { meetingId: string; actions: DetectedAction[]; detectedAt: string | null; model: string | null; }
  interface DetectActionSelectionInput { text: string; segmentId?: string | null; startTime?: number | null; }
  interface DetectedActionDispatchResponse {
    success: boolean; status: DetectedActionStatus;
    externalTaskId?: string; externalTaskKey?: string; externalTaskUrl?: string;
    messageUrl?: string; noteId?: string; chatPrompt?: string; error?: string;
  }
  ```

- **Detection model:** add `ACTION_DETECTION_MODEL` env (default `anthropic/claude-haiku-4-5`). Confirm the exact gateway slug against the gateway model registry before first run; the gateway may expose a dated variant (`anthropic/claude-haiku-4-5-20251001`).
- **Auth:** incoming requests carry gateway-injected user context — use `@CurrentUser() user: RequestUser` + `@RequirePermissions(Permission.MEETING_VIEW)`. Service-to-service calls use the existing clients (`TaskServiceClient`, `CommunicationServiceClient`, `InboxClient`, `GatewayMemoryClient`) which already sign with `INTERNAL_SERVICE_KEY`.
- **Cost ceiling:** exactly 1 Haiku call per meeting (post pass), 1 per on-demand selection, 1 per 10-min live tick. Never per UI interaction.
- **IDs:** `createId()` from `@paralleldrive/cuid2`.

---

### Task 1: Create the `meeting_detected_actions` table (gateway-owned, copied here)

**Files:**
- Create (gateway): `collabute-gateway/src/database/schema/meeting-detected-actions.ts`
- Modify (gateway): `collabute-gateway/src/database/schema/index.ts` (add export)
- Create (here): `src/database/schema/meeting-detected-actions.ts` (verbatim copy)
- Modify (here): `src/database/schema/index.ts` (add export)

**Interfaces:**
- Produces: `meetingDetectedActions` Drizzle table with columns: `id`, `meetingId`, `transcriptionId`, `organizationId`, `intent`, `kind`, `routing`, `status`, `confidence`, `spanSegmentId`, `spanStartTime`, `spanEndTime`, `spanQuote`, `overviewRef`, `proposal` (jsonb), `suggestionId`, `fromLivePass`, `aiModel`, `createdAt`, `updatedAt`.

- [ ] **Step 1: Define the schema in the gateway repo**

In `collabute-gateway/src/database/schema/meeting-detected-actions.ts`:

```ts
import { pgTable, text, real, boolean, jsonb, timestamp, index } from 'drizzle-orm/pg-core';
import { createId } from '@paralleldrive/cuid2';

export interface DetectedActionProposalJson {
  kind: 'CREATE_TASK' | 'LOG_DECISION' | 'SAVE_NOTE' | 'SEND_MESSAGE' | 'ASK_AI';
  title: string;
  body?: string | null;
  destination?: string | null;
  providerType?: 'LINEAR' | 'JIRA' | 'ASANA' | 'MONDAY' | null;
  assigneeName?: string | null;
  assigneeExternalId?: string | null;
  dueDate?: string | null;
  channel?: string | null;
  recipientName?: string | null;
}

export const meetingDetectedActions = pgTable(
  'meeting_detected_actions',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    meetingId: text('meeting_id').notNull(),
    transcriptionId: text('transcription_id').notNull(),
    organizationId: text('organization_id').notNull(),

    intent: text('intent').notNull(), // DetectedActionIntent
    kind: text('kind').notNull(), // DetectedActionKind
    routing: text('routing').notNull().default('DIRECT'), // DetectedActionRouting
    status: text('status').notNull().default('PENDING'), // DetectedActionStatus
    confidence: real('confidence').notNull().default(0.8),

    spanSegmentId: text('span_segment_id'),
    spanStartTime: real('span_start_time'),
    spanEndTime: real('span_end_time'),
    spanQuote: text('span_quote').notNull().default(''),

    overviewRef: text('overview_ref'),
    proposal: jsonb('proposal').$type<DetectedActionProposalJson>().notNull(),
    suggestionId: text('suggestion_id'),
    fromLivePass: boolean('from_live_pass').notNull().default(false),

    aiModel: text('ai_model').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('meeting_detected_actions_meeting_id_idx').on(table.meetingId),
    index('meeting_detected_actions_organization_id_idx').on(table.organizationId),
    index('meeting_detected_actions_status_idx').on(table.status),
  ],
);
```

- [ ] **Step 2: Export it from the gateway schema index**

Add to `collabute-gateway/src/database/schema/index.ts`:

```ts
export * from './meeting-detected-actions';
```

- [ ] **Step 3: Generate + apply the migration in the gateway**

Run (in `collabute-gateway`):
```bash
pnpm drizzle:generate
pnpm drizzle:migrate
```
Expected: a new migration file under the gateway's drizzle migrations dir creating `meeting_detected_actions`, applied cleanly. Do not edit any previously-applied migration.

- [ ] **Step 4: Copy the schema file into meeting-service**

Copy the exact file contents from Step 1 into `src/database/schema/meeting-detected-actions.ts` (this repo). Then add to `src/database/schema/index.ts`:

```ts
export * from './meeting-detected-actions';
```

- [ ] **Step 5: Verify build**

Run: `pnpm run build`
Expected: build succeeds, no TS errors referencing `meetingDetectedActions`.

- [ ] **Step 6: Commit (both repos)**

```bash
# in collabute-gateway
git add src/database/schema/meeting-detected-actions.ts src/database/schema/index.ts src/database/migrations
git commit -m "feat(schema): add meeting_detected_actions table"
# in collabute-meeting-service
git add src/database/schema/meeting-detected-actions.ts src/database/schema/index.ts
git commit -m "feat(schema): vendor meeting_detected_actions schema"
```

---

### Task 2: Wire-contract types + DB↔wire normalizer

**Files:**
- Create: `src/meetings/lib/detected-action.types.ts`
- Create: `src/meetings/lib/detected-action.mapper.ts`

**Interfaces:**
- Consumes: `meetingDetectedActions` table (Task 1).
- Produces:
  - Types: `DetectedAction`, `MeetingActionsResponse`, `DetectActionSelectionInput`, `DetectedActionDispatchResponse`, `DetectActionSelectionSchema` (Zod).
  - `toWireDetectedAction(row: typeof meetingDetectedActions.$inferSelect): DetectedAction`

- [ ] **Step 1: Create the wire types**

In `src/meetings/lib/detected-action.types.ts`, paste the exact contract from Global Constraints, plus the Zod input schema:

```ts
import { z } from 'zod';

export type DetectedActionIntent =
  | 'COMMITMENT' | 'DECISION' | 'OPEN_QUESTION' | 'FOLLOW_UP' | 'REFERENCE';
export type DetectedActionRouting = 'DIRECT' | 'CHAT';
export type DetectedActionKind =
  | 'CREATE_TASK' | 'LOG_DECISION' | 'SAVE_NOTE' | 'SEND_MESSAGE' | 'ASK_AI';
export type DetectedActionStatus = 'PENDING' | 'APPROVED' | 'DISMISSED' | 'EXECUTED';

export interface DetectedActionSpan {
  segmentId: string | null; startTime: number | null; endTime: number | null; quote: string;
}
export interface DetectedActionProposal {
  kind: DetectedActionKind; title: string; body?: string | null;
  destination?: string | null;
  providerType?: 'LINEAR' | 'JIRA' | 'ASANA' | 'MONDAY' | null;
  assigneeName?: string | null; assigneeExternalId?: string | null; dueDate?: string | null;
  channel?: string | null; recipientName?: string | null;
}
export interface DetectedAction {
  id: string; meetingId: string; intent: DetectedActionIntent; confidence: number;
  routing: DetectedActionRouting; status: DetectedActionStatus; span: DetectedActionSpan;
  overviewRef?: string | null; proposal: DetectedActionProposal;
  suggestionId?: string | null; fromLivePass?: boolean; createdAt: string;
}
export interface MeetingActionsResponse {
  meetingId: string; actions: DetectedAction[]; detectedAt: string | null; model: string | null;
}
export interface DetectedActionDispatchResponse {
  success: boolean; status: DetectedActionStatus;
  externalTaskId?: string; externalTaskKey?: string; externalTaskUrl?: string;
  messageUrl?: string; noteId?: string; chatPrompt?: string; error?: string;
}

export const DetectActionSelectionSchema = z.object({
  text: z.string().min(1),
  segmentId: z.string().nullable().optional(),
  startTime: z.number().nullable().optional(),
});
export type DetectActionSelectionInput = z.infer<typeof DetectActionSelectionSchema>;
```

- [ ] **Step 2: Create the row→wire mapper**

In `src/meetings/lib/detected-action.mapper.ts`:

```ts
import type { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import type {
  DetectedAction, DetectedActionIntent, DetectedActionKind,
  DetectedActionRouting, DetectedActionStatus,
} from './detected-action.types';

type Row = typeof meetingDetectedActions.$inferSelect;

export function toWireDetectedAction(row: Row): DetectedAction {
  return {
    id: row.id,
    meetingId: row.meetingId,
    intent: row.intent as DetectedActionIntent,
    confidence: row.confidence,
    routing: row.routing as DetectedActionRouting,
    status: row.status as DetectedActionStatus,
    span: {
      segmentId: row.spanSegmentId,
      startTime: row.spanStartTime,
      endTime: row.spanEndTime,
      quote: row.spanQuote,
    },
    overviewRef: row.overviewRef,
    proposal: {
      kind: row.proposal.kind as DetectedActionKind,
      title: row.proposal.title,
      body: row.proposal.body ?? null,
      destination: row.proposal.destination ?? null,
      providerType: row.proposal.providerType ?? null,
      assigneeName: row.proposal.assigneeName ?? null,
      assigneeExternalId: row.proposal.assigneeExternalId ?? null,
      dueDate: row.proposal.dueDate ?? null,
      channel: row.proposal.channel ?? null,
      recipientName: row.proposal.recipientName ?? null,
    },
    suggestionId: row.suggestionId,
    fromLivePass: row.fromLivePass,
    createdAt: row.createdAt.toISOString(),
  };
}
```

- [ ] **Step 3: Verify build**

Run: `pnpm run build`
Expected: succeeds.

- [ ] **Step 4: Commit**

```bash
git add src/meetings/lib/detected-action.types.ts src/meetings/lib/detected-action.mapper.ts
git commit -m "feat(actions): wire-contract types + row mapper"
```

---

### Task 3: `ActionDetectorService` (Haiku detection pass)

**Files:**
- Create: `src/context-graph/action-detector.service.ts`
- Modify: `src/common/constants.ts` (add `ACTION_DETECTION_MODEL`)
- Modify: `src/context-graph/context-graph.module.ts` (register provider + export)

**Interfaces:**
- Consumes: `VercelAiService.getLanguageModel`, `meetingDetectedActions` (Task 1), mapper + types (Task 2).
- Produces:
  - `ActionDetectorService.isAvailable(): boolean`
  - `detectActions(input: DetectActionsInput): Promise<DetectedAction[]>` where
    `DetectActionsInput = { meetingId; transcriptionId; organizationId; fullText: string; segments: ActionSegment[]; summary?: string; userId?: string; fromLivePass?: boolean }`
    and `ActionSegment = { id: string; text: string; speakerLabel?: string | null; startTime: number; endTime: number }`
  - `detectFromSelection(input: { meetingId; transcriptionId; organizationId; text: string; segmentId?: string | null; startTime?: number | null; userId?: string }): Promise<DetectedAction>`

- [ ] **Step 1: Add the detection model constant**

In `src/common/constants.ts`, after the existing model constants:

```ts
export const ACTION_DETECTION_MODEL =
  process.env.ACTION_DETECTION_MODEL ?? 'anthropic/claude-haiku-4-5';
```

- [ ] **Step 2: Create the service (mirrors DecisionExtractorService)**

In `src/context-graph/action-detector.service.ts`:

```ts
import { Injectable, Logger } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { VercelAiService, type LlmAnalyticsContext } from '../ai/vercel-ai.service';
import { ACTION_DETECTION_MODEL } from '../common/constants';
import { DrizzleService } from '../database/drizzle.service';
import { meetingDetectedActions } from '../database/schema/meeting-detected-actions';
import { toWireDetectedAction } from '../meetings/lib/detected-action.mapper';
import type { DetectedAction } from '../meetings/lib/detected-action.types';

const INTENT = ['COMMITMENT', 'DECISION', 'OPEN_QUESTION', 'FOLLOW_UP', 'REFERENCE'] as const;
const KIND = ['CREATE_TASK', 'LOG_DECISION', 'SAVE_NOTE', 'SEND_MESSAGE', 'ASK_AI'] as const;
const ROUTING = ['DIRECT', 'CHAT'] as const;

const DetectedItemSchema = z.object({
  intent: z.enum(INTENT),
  kind: z.enum(KIND),
  routing: z.enum(ROUTING),
  confidence: z.number().min(0).max(1),
  quote: z.string(),
  sourceSpeakerLabel: z.string().optional(),
  title: z.string(),
  assigneeName: z.string().optional(),
  dueDate: z.string().optional(), // ISO date if explicit, else omit
  channel: z.string().optional(),
  recipientName: z.string().optional(),
});
const DetectionResponseSchema = z.object({ actions: z.array(DetectedItemSchema) });
type DetectedItem = z.infer<typeof DetectedItemSchema>;

export interface ActionSegment {
  id: string; text: string; speakerLabel?: string | null; startTime: number; endTime: number;
}
export interface DetectActionsInput {
  meetingId: string; transcriptionId: string; organizationId: string;
  fullText: string; segments: ActionSegment[]; summary?: string;
  userId?: string; fromLivePass?: boolean;
}

const SYSTEM_PROMPT = `You classify meeting moments into actionable intents. For each clear moment, emit ONE action.

INTENT → KIND → ROUTING:
- COMMITMENT (a promise/action item: "I'll send X by Friday") → CREATE_TASK → DIRECT
- DECISION (a firm call: "we're going with X, that's final") → LOG_DECISION → DIRECT
- OPEN_QUESTION (unresolved/blocker: "we still don't know the budget") → ASK_AI → CHAT
- FOLLOW_UP (loop someone in: "let's tell Priya") → SEND_MESSAGE → DIRECT
- REFERENCE (a fact worth keeping: "the cap is 100 req/s") → SAVE_NOTE → DIRECT

Rules:
- Only emit high-signal moments. Skip hypotheticals ("we could"), questions without a blocker, and idle chatter.
- "quote" MUST be copied verbatim from the transcript (used to anchor the action).
- confidence: 0.9+ explicit, 0.7-0.9 strong, 0.5-0.7 soft. Below 0.5: skip.
- title: action-oriented, 2-10 words.
- Fill assigneeName / dueDate / recipientName / channel ONLY when explicitly stated.
- Return an empty array if nothing qualifies.`;

@Injectable()
export class ActionDetectorService {
  private readonly logger = new Logger(ActionDetectorService.name);
  private readonly model = ACTION_DETECTION_MODEL;

  constructor(
    private readonly vercelAi: VercelAiService,
    private readonly drizzle: DrizzleService,
  ) {}

  isAvailable(): boolean {
    return Boolean(this.vercelAi.getGateway());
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
    };
  }

  /** Anchor a verbatim quote back onto a segment id + timestamps. */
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
          assigneeName: item.assigneeName ?? null,
          dueDate: item.dueDate ?? null,
          channel: item.channel ?? null,
          recipientName: item.recipientName ?? null,
          providerType: item.kind === 'CREATE_TASK' ? 'LINEAR' : null,
        },
        fromLivePass: input.fromLivePass ?? false,
        aiModel: this.model,
      };
    });
    const inserted = await this.drizzle.db
      .insert(meetingDetectedActions)
      .values(rows)
      .returning();
    return inserted.map(toWireDetectedAction);
  }

  async detectActions(input: DetectActionsInput): Promise<DetectedAction[]> {
    if (!this.isAvailable()) {
      this.logger.warn('AI gateway unavailable; skipping action detection');
      return [];
    }
    const transcript = input.segments
      .map((s) => `[${s.speakerLabel || 'Unknown'}] ${s.text}`)
      .join('\n');
    if (transcript.length < 100) return [];

    const userPrompt = `${input.summary ? `Meeting summary:\n${input.summary}\n\n` : ''}Transcript:\n${transcript.slice(0, 15000)}`;

    const { output } = await generateText({
      model: this.vercelAi.getLanguageModel(
        this.model,
        this.analyticsContext(input.meetingId, input.organizationId, input.userId),
      ),
      system: SYSTEM_PROMPT,
      prompt: userPrompt,
      output: Output.object({ schema: DetectionResponseSchema }),
    });

    const items = (output?.actions ?? []).filter((a) => a.confidence >= 0.5);
    return this.persist(items, input);
  }

  async detectFromSelection(input: {
    meetingId: string; transcriptionId: string; organizationId: string;
    text: string; segmentId?: string | null; startTime?: number | null; userId?: string;
  }): Promise<DetectedAction> {
    if (!this.isAvailable()) {
      throw new Error('AI gateway unavailable');
    }
    const { output } = await generateText({
      model: this.vercelAi.getLanguageModel(
        this.model,
        this.analyticsContext(input.meetingId, input.organizationId, input.userId),
      ),
      system: SYSTEM_PROMPT,
      prompt: `Classify this single selected passage into exactly one action.\nPassage:\n${input.text}`,
      output: Output.object({ schema: DetectedItemSchema }),
    });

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
          assigneeName: item.assigneeName ?? null,
          dueDate: item.dueDate ?? null,
          channel: item.channel ?? null,
          recipientName: item.recipientName ?? null,
          providerType: item.kind === 'CREATE_TASK' ? 'LINEAR' : null,
        },
        fromLivePass: false,
        aiModel: this.model,
      })
      .returning();
    return toWireDetectedAction(row);
  }
}
```

> Note: confirm `DrizzleService` import path matches the repo (the workflow accesses `deps.drizzle.db`; use the same injectable the other services use). If `getGateway()` is named differently on `VercelAiService`, use whatever `DecisionExtractorService` calls (it guards with `this.vercelAi.getGateway()`).

- [ ] **Step 3: Register the provider**

In `src/context-graph/context-graph.module.ts`, add `ActionDetectorService` to `providers` and `exports`:

```ts
import { ActionDetectorService } from './action-detector.service';
// ...
@Module({
  // imports: [ ...existing... ]
  providers: [/* ...existing..., */ ActionDetectorService],
  exports: [/* ...existing..., */ ActionDetectorService],
})
export class ContextGraphModule {}
```

- [ ] **Step 4: Verify build + lint**

Run: `pnpm run build && pnpm run lint`
Expected: succeeds.

- [ ] **Step 5: Commit**

```bash
git add src/context-graph/action-detector.service.ts src/common/constants.ts src/context-graph/context-graph.module.ts
git commit -m "feat(actions): ActionDetectorService Haiku detection pass"
```

---

### Task 4: Hook the detection step into the meeting processor workflow

**Files:**
- Modify: `src/inngest/workflows/meeting-processor.workflow.ts` (add `detect-smart-actions` step after `background-enrichment`)
- Modify: `src/inngest/inngest.functions.ts` (add `actionDetector` to `InngestDependencies`)
- Modify: `src/main.ts` (inject `app.get(ActionDetectorService)`)

**Interfaces:**
- Consumes: `ActionDetectorService.detectActions` (Task 3), `transcriptionSegments` query (existing in the workflow at the suggestions step).

- [ ] **Step 1: Add `actionDetector` to the deps type**

In `src/inngest/inngest.functions.ts`, in the `InngestDependencies` interface:

```ts
import type { ActionDetectorService } from '../context-graph/action-detector.service';
// ...
export interface InngestDependencies {
  // ...existing deps...
  actionDetector?: ActionDetectorService;
}
```

- [ ] **Step 2: Inject it at bootstrap**

In `src/main.ts`, where `createInngestFunctions({ ... })` is called, add:

```ts
import { ActionDetectorService } from './context-graph/action-detector.service';
// ...
actionDetector: app.get(ActionDetectorService),
```

- [ ] **Step 3: Add the workflow step**

In `src/inngest/workflows/meeting-processor.workflow.ts`, immediately after the `background-enrichment` step (around line 318) and before `rebuild-meeting-search-index`:

```ts
await step.run('detect-smart-actions', async () => {
  if (!deps.actionDetector?.isAvailable()) {
    console.log('[actions] detector unavailable, skipping');
    return { detected: 0 };
  }
  if (!transcription.fullText?.trim()) {
    return { detected: 0 };
  }
  const segments = await deps.drizzle.db
    .select({
      id: transcriptionSegments.id,
      text: transcriptionSegments.text,
      startTime: transcriptionSegments.startTime,
      endTime: transcriptionSegments.endTime,
      speakerLabel: transcriptionSegments.speakerLabel,
    })
    .from(transcriptionSegments)
    .where(eq(transcriptionSegments.transcriptionId, transcription.id));

  const actions = await deps.actionDetector.detectActions({
    meetingId,
    transcriptionId: transcription.id,
    organizationId,
    fullText: transcription.fullText,
    segments,
    summary: briefResult?.summary,
    userId: backgroundMeetingInfo?.createdBy,
    fromLivePass: false,
  });
  console.log(`[actions] detected ${actions.length} for meeting ${meetingId}`);
  return { detected: actions.length };
});
```

> Note: reuse the same `transcription`, `transcriptionSegments`, `eq`, `briefResult`, and `backgroundMeetingInfo` bindings already present in that workflow scope (the suggestions step at ~line 415 already queries `transcriptionSegments` the same way — mirror it exactly).

- [ ] **Step 4: Verify build**

Run: `pnpm run build`
Expected: succeeds.

- [ ] **Step 5: Manual end-to-end check**

Run: `pnpm local:dev`, then trigger a completed meeting (or replay a `meeting/processing.started` event for an existing meeting id). Query the DB:
```bash
psql "$DATABASE_URL" -c "select intent, kind, status, span_quote from meeting_detected_actions order by created_at desc limit 10;"
```
Expected: rows populated for a meeting with action-like content.

- [ ] **Step 6: Commit**

```bash
git add src/inngest/workflows/meeting-processor.workflow.ts src/inngest/inngest.functions.ts src/main.ts
git commit -m "feat(actions): run detection pass in meeting processor workflow"
```

---

### Task 5: `GET /meetings/:id/actions` (serve the map)

**Files:**
- Create: `src/meetings/services/meeting-actions.service.ts`
- Modify: `src/meetings/meetings.controller.ts` (route + constructor dep)
- Modify: `src/meetings/meetings.module.ts` (provider)

**Interfaces:**
- Consumes: `meetingDetectedActions` table, `toWireDetectedAction`, `MeetingAccessService` (existing — used by other meeting routes for authz).
- Produces: `MeetingActionsService.list(meetingId, organizationId): Promise<MeetingActionsResponse>`

- [ ] **Step 1: Create the service**

In `src/meetings/services/meeting-actions.service.ts`:

```ts
import { Injectable } from '@nestjs/common';
import { eq, and, desc } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import type { MeetingActionsResponse } from '../lib/detected-action.types';

@Injectable()
export class MeetingActionsService {
  constructor(private readonly drizzle: DrizzleService) {}

  async list(meetingId: string, organizationId: string): Promise<MeetingActionsResponse> {
    const rows = await this.drizzle.db
      .select()
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, organizationId),
        ),
      )
      .orderBy(desc(meetingDetectedActions.createdAt));

    const actions = rows.map(toWireDetectedAction);
    return {
      meetingId,
      actions,
      detectedAt: rows.at(-1)?.createdAt.toISOString() ?? null,
      model: rows[0]?.aiModel ?? null,
    };
  }
}
```

- [ ] **Step 2: Register provider**

In `src/meetings/meetings.module.ts` add `MeetingActionsService` to `providers`.

- [ ] **Step 3: Add the route**

In `src/meetings/meetings.controller.ts`, add the constructor dependency and route:

```ts
// constructor param:
private readonly actionsService: MeetingActionsService,

@Get(':id/actions')
@RequirePermissions(Permission.MEETING_VIEW)
async getActions(@CurrentUser() user: RequestUser, @Param('id') meetingId: string) {
  await this.accessService.assertCanView(user, meetingId); // mirror existing transcript route's authz call
  return this.actionsService.list(meetingId, user.organizationId);
}
```

> Note: use whatever authz helper the existing `GET :id/transcript` route uses (`accessService.*`). If that route does no explicit check beyond `@RequirePermissions`, drop the `assertCanView` line to match.

- [ ] **Step 4: Verify build**

Run: `pnpm run build`
Expected: succeeds.

- [ ] **Step 5: Curl check**

Run `pnpm local:dev`, then:
```bash
curl -s -H "x-user-id: <uid>" -H "x-organization-id: <org>" \
  http://localhost:3001/meetings/<meetingId>/actions | jq
```
Expected: `{ "meetingId": "...", "actions": [...], "detectedAt": "...", "model": "anthropic/claude-haiku-4-5" }`.

- [ ] **Step 6: Commit**

```bash
git add src/meetings/services/meeting-actions.service.ts src/meetings/meetings.controller.ts src/meetings/meetings.module.ts
git commit -m "feat(actions): GET /meetings/:id/actions"
```

---

### Task 6: `POST /meetings/:id/actions/detect` (on-demand selection)

**Files:**
- Modify: `src/meetings/meetings.controller.ts` (route)
- Modify: `src/meetings/meetings.module.ts` (ensure `ContextGraphModule` imported so `ActionDetectorService` is injectable, or inject via the service)

**Interfaces:**
- Consumes: `ActionDetectorService.detectFromSelection` (Task 3), `DetectActionSelectionSchema` (Task 2), and the meeting's `transcriptionId` (fetch via existing transcription lookup).

- [ ] **Step 1: Ensure the detector is injectable into the meetings controller**

In `src/meetings/meetings.module.ts`, add `ContextGraphModule` to `imports` (it exports `ActionDetectorService` after Task 3). Add to controller constructor:

```ts
private readonly actionDetector: ActionDetectorService,
```

- [ ] **Step 2: Add the route**

In `src/meetings/meetings.controller.ts`:

```ts
@Post(':id/actions/detect')
@RequirePermissions(Permission.MEETING_VIEW)
async detectAction(
  @CurrentUser() user: RequestUser,
  @Param('id') meetingId: string,
  @Body(new ZodValidationPipe(DetectActionSelectionSchema)) input: DetectActionSelectionInput,
) {
  const transcript = await this.transcriptionService.getByMeetingId(meetingId); // existing method used by GET :id/transcript
  return this.actionDetector.detectFromSelection({
    meetingId,
    transcriptionId: transcript.id,
    organizationId: user.organizationId,
    text: input.text,
    segmentId: input.segmentId ?? null,
    startTime: input.startTime ?? null,
    userId: user.id,
  });
}
```

> Note: use the exact transcription lookup the `GET :id/transcript` route uses to obtain `transcriptionId` (method name may differ — match it).

- [ ] **Step 3: Verify build**

Run: `pnpm run build`
Expected: succeeds.

- [ ] **Step 4: Curl check**

```bash
curl -s -X POST -H "x-user-id: <uid>" -H "x-organization-id: <org>" \
  -H "Content-Type: application/json" \
  -d '{"text":"I will send the spec by Friday","segmentId":null,"startTime":271}' \
  http://localhost:3001/meetings/<meetingId>/actions/detect | jq
```
Expected: a single `DetectedAction` JSON with `intent: "COMMITMENT"`, `kind: "CREATE_TASK"`.

- [ ] **Step 5: Commit**

```bash
git add src/meetings/meetings.controller.ts src/meetings/meetings.module.ts
git commit -m "feat(actions): POST /meetings/:id/actions/detect (on-demand)"
```

---

### Task 7: `ActionDispatcherService` + `POST /meetings/:id/actions/:actionId/dispatch`

**Files:**
- Create: `src/meetings/services/action-dispatcher.service.ts`
- Modify: `src/meetings/meetings.controller.ts` (route)
- Modify: `src/meetings/meetings.module.ts` (provider + ensure clients available)

**Interfaces:**
- Consumes: `TaskServiceClient`, `CommunicationServiceClient`, `InboxClient` (existing in `src/common/clients`), `meetingDetectedActions`.
- Produces: `ActionDispatcherService.dispatch(meetingId, actionId, user): Promise<DetectedActionDispatchResponse>`

- [ ] **Step 1: Create the dispatcher**

In `src/meetings/services/action-dispatcher.service.ts`:

```ts
import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { eq, and } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import { TaskServiceClient } from '../../common/clients/task-service.client';
import { CommunicationServiceClient } from '../../common/clients/communication-service.client';
import { InboxClient } from '../../common/clients/inbox.client';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import type { RequestUser } from '../../common';
import type { DetectedActionDispatchResponse } from '../lib/detected-action.types';

@Injectable()
export class ActionDispatcherService {
  private readonly logger = new Logger(ActionDispatcherService.name);
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly taskClient: TaskServiceClient,
    private readonly commClient: CommunicationServiceClient,
    private readonly inboxClient: InboxClient,
  ) {}

  async dispatch(
    meetingId: string,
    actionId: string,
    user: RequestUser,
  ): Promise<DetectedActionDispatchResponse> {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, user.organizationId),
        ),
      );
    if (!row) throw new NotFoundException('Action not found');
    const action = toWireDetectedAction(row);

    try {
      let result: DetectedActionDispatchResponse;
      switch (action.proposal.kind) {
        case 'CREATE_TASK': {
          const created = await this.taskClient.createTaskFromAction({
            organizationId: user.organizationId,
            userId: user.id,
            meetingId,
            title: action.proposal.title,
            assigneeName: action.proposal.assigneeName ?? undefined,
            dueDate: action.proposal.dueDate ?? undefined,
            sourceQuote: action.span.quote,
          });
          result = {
            success: true, status: 'EXECUTED',
            externalTaskId: created.externalTaskId,
            externalTaskKey: created.externalTaskKey,
            externalTaskUrl: created.externalTaskUrl,
          };
          break;
        }
        case 'SEND_MESSAGE': {
          const sent = await this.commClient.sendMessageFromAction({
            organizationId: user.organizationId,
            userId: user.id,
            channel: action.proposal.channel ?? undefined,
            recipientName: action.proposal.recipientName ?? undefined,
            text: action.proposal.title,
          });
          result = { success: true, status: 'EXECUTED', messageUrl: sent.messageUrl };
          break;
        }
        case 'LOG_DECISION':
        case 'SAVE_NOTE': {
          const note = await this.inboxClient.createNoteFromAction({
            organizationId: user.organizationId,
            userId: user.id,
            meetingId,
            title: action.proposal.title,
            body: action.span.quote,
            kind: action.proposal.kind,
          });
          result = { success: true, status: 'EXECUTED', noteId: note.id };
          break;
        }
        case 'ASK_AI': {
          // CHAT-routed: no external side effect — return a pre-seeded prompt the UI opens in chat.
          result = {
            success: true, status: 'EXECUTED',
            chatPrompt: `About this meeting moment — "${action.span.quote}". ${action.proposal.title}`,
          };
          break;
        }
        default:
          result = { success: false, status: 'PENDING', error: 'Unknown action kind' };
      }

      if (result.success) {
        await this.drizzle.db
          .update(meetingDetectedActions)
          .set({ status: 'EXECUTED' })
          .where(eq(meetingDetectedActions.id, actionId));
      }
      return result;
    } catch (error) {
      this.logger.error(`Dispatch failed for ${actionId}`, error as Error);
      return {
        success: false, status: 'PENDING',
        error: error instanceof Error ? error.message : 'Dispatch failed',
      };
    }
  }
}
```

> Note: `createTaskFromAction`, `sendMessageFromAction`, `createNoteFromAction` are thin wrappers you add to the respective existing clients. If those clients already expose a create method (e.g. `TaskServiceClient` already POSTs `/suggestions/generate`), add a sibling method that POSTs the create/dispatch endpoint with the `INTERNAL_SERVICE_KEY` header the client already sets. Keep the return shapes as used above.

- [ ] **Step 2: Add the client wrapper methods**

Add to `src/common/clients/task-service.client.ts` a `createTaskFromAction(input): Promise<{ externalTaskId?: string; externalTaskKey?: string; externalTaskUrl?: string }>` that POSTs to the task service's task-create endpoint using the existing `this.baseUrl` + internal-context header pattern. Do the same for `CommunicationServiceClient.sendMessageFromAction` (returns `{ messageUrl?: string }`) and `InboxClient.createNoteFromAction` (returns `{ id: string }`), mirroring each client's existing request helper.

- [ ] **Step 3: Register provider + route**

In `meetings.module.ts` add `ActionDispatcherService` to providers (the three clients are already provided in `CommonModule`/their module — import if needed). In `meetings.controller.ts`:

```ts
private readonly dispatcher: ActionDispatcherService,

@Post(':id/actions/:actionId/dispatch')
@RequirePermissions(Permission.MEETING_VIEW)
async dispatchAction(
  @CurrentUser() user: RequestUser,
  @Param('id') meetingId: string,
  @Param('actionId') actionId: string,
) {
  return this.dispatcher.dispatch(meetingId, actionId, user);
}
```

- [ ] **Step 4: Verify build + lint**

Run: `pnpm run build && pnpm run lint`
Expected: succeeds.

- [ ] **Step 5: Curl check (decision → note)**

```bash
curl -s -X POST -H "x-user-id: <uid>" -H "x-organization-id: <org>" \
  http://localhost:3001/meetings/<meetingId>/actions/<actionId>/dispatch | jq
```
Expected: `{ "success": true, "status": "EXECUTED", "noteId": "..." }` (or `externalTaskId` for a task), and the row's `status` is now `EXECUTED`.

- [ ] **Step 6: Commit**

```bash
git add src/meetings/services/action-dispatcher.service.ts src/meetings/meetings.controller.ts src/meetings/meetings.module.ts src/common/clients
git commit -m "feat(actions): dispatch approved actions to task/comm/inbox pipelines"
```

---

### Task 8: Live incremental detection (~10 min)

**Files:**
- Create: `src/inngest/workflows/live-action-detection.workflow.ts`
- Modify: `src/inngest/inngest.functions.ts` (register the function)

**Interfaces:**
- Consumes: `ActionDetectorService.detectActions` with `fromLivePass: true`, `transcriptionSegments`.
- Produces: an Inngest cron/scheduled function that, for each actively-recording meeting, detects actions on segments newer than the last live run and dedups against existing rows.

- [ ] **Step 1: Create the live workflow**

In `src/inngest/workflows/live-action-detection.workflow.ts`:

```ts
import { eq, and, gt } from 'drizzle-orm';
import type { InngestDependencies } from '../inngest.functions';

// Runs on a 10-minute cron. For each RECORDING meeting, detect actions on
// segments added since the last live pass and append (dedup by quote).
export function createLiveActionDetection(inngest: any, deps: InngestDependencies) {
  return inngest.createFunction(
    { id: 'live-action-detection' },
    { cron: '*/10 * * * *' },
    async ({ step }: any) => {
      if (!deps.actionDetector?.isAvailable()) return { meetings: 0 };

      const recording = await step.run('list-recording', async () =>
        deps.meetings.listByStatus('RECORDING'),
      );

      for (const m of recording) {
        await step.run(`detect-live-${m.id}`, async () => {
          const transcript = await deps.transcription.getByMeetingId(m.id);
          if (!transcript) return;
          const sinceQuotes = new Set(
            (
              await deps.drizzle.db
                .select({ q: /* meetingDetectedActions.spanQuote */ undefined as any })
                .from(/* meetingDetectedActions */ undefined as any)
                .where(eq(/* meetingDetectedActions.meetingId */ undefined as any, m.id))
            ).map((r: any) => r.q),
          );
          const segments = await deps.drizzle.db
            .select()
            .from(/* transcriptionSegments */ undefined as any)
            .where(
              and(
                eq(/* transcriptionSegments.transcriptionId */ undefined as any, transcript.id),
                gt(/* transcriptionSegments.startTime */ undefined as any, m.lastLiveActionAt ?? 0),
              ),
            );
          const detected = await deps.actionDetector!.detectActions({
            meetingId: m.id,
            transcriptionId: transcript.id,
            organizationId: m.organizationId,
            fullText: segments.map((s: any) => s.text).join('\n'),
            segments,
            fromLivePass: true,
          });
          // The detector inserts rows; drop any whose quote already existed.
          // (Simplest: filter in the prompt via a "do not repeat" list, or
          //  delete dupes here by matching sinceQuotes.)
          void sinceQuotes;
          void detected;
        });
      }
      return { meetings: recording.length };
    },
  );
}
```

> Note: the `undefined as any` placeholders mark the exact imports to fill from the schema (`meetingDetectedActions`, `transcriptionSegments`) and the real `deps.meetings.listByStatus` / `deps.transcription.getByMeetingId` method names — match them to the existing service signatures. Dedup approach: pass the already-detected quotes into `detectActions` as a "do not repeat" list (add an optional `excludeQuotes?: string[]` param to `detectActions` and inject it into the prompt) — this is cheaper and cleaner than post-hoc deletion. Add that param if you want strict dedup; otherwise the post-meeting pass (Task 4) reconciles at the end.

- [ ] **Step 2: Register the function**

In `src/inngest/inngest.functions.ts`, add `createLiveActionDetection(inngest, deps)` to the returned functions array.

- [ ] **Step 3: Verify build**

Run: `pnpm run build`
Expected: succeeds (after replacing placeholders with real bindings).

- [ ] **Step 4: Commit**

```bash
git add src/inngest/workflows/live-action-detection.workflow.ts src/inngest/inngest.functions.ts
git commit -m "feat(actions): 10-min live incremental detection pass"
```

---

### Task 9: Flip the desktop client to the real backend

**Files:**
- Modify: `collabute-desktop/src/renderer/hooks/use-meeting-actions.ts:line with USE_MOCK`

**Interfaces:**
- Consumes: the three endpoints from Tasks 5–7 via `window.collabute.meetingActions.*` (preload contract already shipped).

- [ ] **Step 1: Flip the flag**

In `collabute-desktop/src/renderer/hooks/use-meeting-actions.ts`:

```ts
const USE_MOCK = false;
```

- [ ] **Step 2: Verify desktop typecheck**

Run (in `collabute-desktop`): `npm run typecheck`
Expected: `exit 0`, 0 errors.

- [ ] **Step 3: Manual smoke test**

Launch the desktop app pointed at the local/staging gateway, open a completed meeting → Overview shows "Smart actions"; Transcript shows intent markers; select text → "What can I do with this? ⌘K" → action appears; approve → dispatch round-trips.

- [ ] **Step 4: Commit**

```bash
git add src/renderer/hooks/use-meeting-actions.ts
git commit -m "feat(actions): use real backend for meeting smart actions"
```

---

## Self-Review

**Spec coverage:**
- Post-meeting Haiku pass → Task 3 + Task 4. ✓
- Per-meeting action map storage → Task 1. ✓
- `GET/POST/POST` endpoints matching the shipped preload contract → Tasks 5, 6, 7. ✓
- DIRECT vs CHAT routing + dispatch fan-out → Task 7 (CREATE_TASK/SEND_MESSAGE/LOG_DECISION/SAVE_NOTE/ASK_AI). ✓
- On-demand single-selection detection → Task 6 + `detectFromSelection` in Task 3. ✓
- 10-min live pass → Task 8. ✓
- Wire-contract fidelity → Task 2 types copied verbatim from the desktop `DetectedAction`. ✓
- Cost ceiling (1 call/meeting + on-demand + live) → enforced by where calls are placed (workflow step, detect route, cron). ✓

**Known adaptation points (verify against repo at execution time, not placeholders):**
- `DrizzleService` import path and `db` accessor (mirror `DecisionExtractorService` / the workflow's `deps.drizzle.db`).
- `VercelAiService.getGateway()` method name (the decision extractor guards on it).
- Transcription lookup method used by `GET :id/transcript` (`transcriptionService.getByMeetingId` assumed) — match exact name for Task 6.
- `MeetingAccessService` authz call used by existing read routes (Task 5).
- Existing create/send endpoints on `TaskServiceClient` / `CommunicationServiceClient` / `InboxClient` (Task 7 adds sibling methods following each client's request helper).
- `deps.meetings.listByStatus('RECORDING')` and the `meetings.status` value for active recording (Task 8).

**Type consistency:** `DetectedAction` shape is identical across Task 2 (types), Task 3 (persist→map), Tasks 5–7 (serve/dispatch) and the desktop client. `proposal` is stored as jsonb and round-tripped through `toWireDetectedAction`. Intent/kind/routing/status string unions match the desktop unions exactly.

**Migration ownership:** Task 1 is explicitly cross-repo (define+migrate in gateway, copy file here) because `schema-owner-guard.ts` blocks local migrations.
