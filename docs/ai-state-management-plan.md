# AI State Management Plan

> "What does the agent currently know, remember, and owe?"

## Current State

### What's Working

- **Conversation history in Redis**: Stored at `chat:history:{conversationId}` with 24h TTL, max 20 messages, each truncated at 4000 chars. Provides short-term memory for follow-up turns.
- **Enhanced conversation scope memory**: `ConversationScopeMemory` at `chat:scope:{conversationId}` now tracks Vercel project/deployment/log scope, Slack channel/thread scope, Linear/Jira issue scope, task scope, meeting scope, calendar scope, conversation topics, last intent, and last tool calls across turns.
- **Longer-lived scope retention**: Scope memory now uses a 7-day TTL instead of 24 hours so valuable context survives follow-up conversations.
- **Scope-aware routing**: Follow-up messages like "assign it to Alex" or "reply there" can inherit task/Slack intent from stored scope instead of falling back to general routing.
- **Auto-populated scope updates**: Task, meeting, calendar, Slack, Linear, Jira, and Vercel tool results now feed scope memory automatically so later turns can reuse the resolved entity without repeating identifiers.
- **Conversation summaries**: Older turns are now summarized into structured `ConversationSummary` data in `chat:summary:{conversationId}` when history grows past 20 messages, while the latest 10 turns remain verbatim.
- **Summary-aware prompts**: Homepage chat and agent chat prepend a structured "Previous Conversation Summary" section before scope memory so the model can keep older task keys, meetings, and decisions in play without replaying the full transcript.
- **Typed persistent agent memories**: `agent-memory.types.ts` defines durable `AgentMemory` records and typed `AgentMemoryUserContext` for recent tasks, meetings, preferred channels/projects, and work patterns.
- **Gateway memory retrieval with typed payloads**: `gateway-memory.client.ts` now supports `memories` and `userContext` alongside legacy `systemPromptAddendum`, preserving backward compatibility while enabling typed evidence injection.
- **Memory-aware evidence injection**: `EvidenceBuilder` now injects selected persistent memories and typed user context into prompts using confidence-aware relevance rules instead of relying only on raw memory text.
- **Post-response memory extraction loop**: Completed homepage and agent replies now trigger asynchronous memory extraction and store the resulting durable memories back to the gateway via `/internal/context/memory/store`.
- **Run inspection endpoints**: Admin/owner-only internal endpoints now expose `GET /api/chat/runs/:runId` and `GET /api/chat/conversations/:conversationId/runs` so runs can be inspected without digging through Redis manually.
- **Replay interface**: `POST /api/chat/runs/:runId/replay` replays a stored run against current chat logic using the saved message, history, and user context snapshot, with optional model and intent overrides, and returns both the original and replayed run for comparison.
- **Replay-ready run input**: New runs now persist input history, meeting scope, and a user-context snapshot (name/email/org/role/permissions) so replay has enough context to reproduce the original request shape.
- **Pending action state**: `PendingAction` at `pending:action:{pendingId}` with 5-min TTL stores task/calendar/email mutations awaiting user confirmation. Includes `userId` and `organizationId` for authorization checks.
- **Pending disambiguation state**: `PendingDisambiguation` at `pending:disambiguation:{pendingId}` with 10-min TTL stores multi-option choices awaiting user selection.
- **Structured run object**: `run.types.ts` and `run.service.ts` persist per-chat run state in Redis, including routing, tool calls, evidence, output, metadata, and status transitions.
- **Typed evidence system**: `evidence.types.ts` and `evidence-builder.ts` convert gateway memory, scope memory, retrieval, and tool results into typed evidence items with provenance, confidence, token budgeting, and structured prompt rendering.
- **Memory injection with provenance**: Agent/system prompts now use `EvidenceBuilder.buildPromptSection()` instead of raw `systemPromptAddendum` string injection, and stream chat scope memory is appended as structured evidence.
- **Context graph events**: `chat.completed`, `meeting.completed`, `decision.extracted`, `topic.extracted` events published via Redis Pub/Sub for downstream processing.
- **PostHog traces**: Every chat interaction is traced with intent, tools, latency, and tool call details.

### Critical Gaps

| Gap | Severity | Details |
|-----|----------|---------|
| **Run state not fully integrated into agent chat** | MEDIUM | `Run` persistence exists for homepage chat, but `streamAgentChat` still keeps routing/retry/tool-call state in local variables and does not persist a full run record |
| **Persistent memory extraction is fire-and-forget** | MEDIUM | Memory extraction/store now exists, but it runs asynchronously after responses and is not retried or reflected in run state, so transient gateway failures can silently skip memory writes |
| **Scope memory stores only the latest entity per domain** | MEDIUM | The enhanced scope keeps one active task/meeting/event/issue per domain, which is good for follow-ups but still weak for requests like "compare the first two tasks" or "go back to the earlier meeting" |
| **Conversation summaries are heuristic-protected, not artifact-aware** | LOW | Summary exclusion currently relies on message-content patterns and recency, because history storage still does not persist explicit artifact metadata for previews/disambiguation prompts |
| **Replay only covers homepage runs today** | LOW | Replay uses the stored homepage `Run.input` snapshot. Agent-chat replay is still limited because agent runs are not yet persisted with full context the same way homepage runs are |
| **No feedback loop from traces to state** | LOW | User feedback (thumbs up/down) doesn't exist yet. Even when it does, there's no mechanism to store "this response was poor" in the run state for future reference |

---

## Implementation Plan

### Phase 1: Structured Run Object (Day 1-3)

**Goal**: Replace scattered local variables with a typed `Run` object that captures the full lifecycle of a chat interaction.

**Implementation**:

1. Create `src/chat/run.types.ts`:

```typescript
interface Run {
  id: string;                          // traceId (cuid2)
  conversationId: string;
  userId: string;
  organizationId: string;

  // Input
  input: {
    message: string;
    history: ConversationMessage[];
    attachments?: Array<{ type: string; name: string; sizeBytes: number }>;
    intent?: ChatIntent;
  };

  // Routing
  routing: {
    primaryIntent: ChatIntent;
    candidateIntents: ChatIntent[];
    routeReason: string;
    selectedTools: string[];
    retryMode: 'none' | 'broaden-on-unavailable-tool';
    retries: RetryAttempt[];
  };

  // Tool calls
  toolCalls: ToolCallRecord[];

  // Evidence
  evidence: EvidenceRecord[];

  // Output
  output: {
    response: string;
    artifactType?: string;            // 'task_preview' | 'disambiguation_prompt' | etc.
    requiresConfirmation?: boolean;
  };

  // Metadata
  metadata: {
    model: string;
    startTime: number;                 // epoch ms
    firstTokenTime?: number;           // epoch ms
    endTime?: number;                   // epoch ms
    totalTokens?: number;
    casual?: boolean;                   // true if short-circuited by casual guard
  };

  // Status
  status: 'routing' | 'streaming' | 'completed' | 'failed';
  error?: string;
}

interface RetryAttempt {
  attempt: number;
  reason: string;                       // 'unavailable_tool' | 'tool_error' | 'empty_response'
  originalTools: string[];
  broadenedTools: string[];
  timestamp: number;
}

interface ToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: {
    type: string;
    data: Record<string, unknown>;
  };
  error?: string;
  durationMs: number;
  fromCache: boolean;                   // Whether result came from tool cache
}

interface EvidenceRecord {
  type: 'memory' | 'tool_result' | 'scope_memory' | 'retrieval';
  source: string;                       // 'gateway_memory' | 'getMyTasks' | 'scope' | etc.
  content: string;                      // The actual evidence text
  confidence: number;                   // 0-1
  timestamp: number;
  used: boolean;                        // Whether the LLM actually referenced this in its response
}
```

2. Create `src/chat/run.service.ts`:

```typescript
class RunService {
  // Create a new run, store initial state in Redis
  async createRun(input: Partial<Run>): Promise<Run>;

  // Update run state at each phase transition
  async updateRun(runId: string, updates: Partial<Run>): Promise<void>;

  // Append a tool call record
  async appendToolCall(runId: string, toolCall: ToolCallRecord): Promise<void>;

  // Append an evidence record
  async appendEvidence(runId: string, evidence: EvidenceRecord): Promise<void>;

  // Finalize the run (set status, duration, tokens)
  async finalizeRun(runId: string, output: Run['output']): Promise<void>;

  // Get a run by ID (for debugging/replay)
  async getRun(runId: string): Promise<Run | null>;

  // Get recent runs for a conversation (for context building)
  async getConversationRuns(conversationId: string, limit: number): Promise<Run[]>;
}
```

3. Redis storage:
   - Key: `run:{id}` — JSON-serialized Run, TTL: 7 days
   - Key: `run:conversation:{conversationId}` — Sorted set of run IDs by timestamp, TTL: 7 days
   - This allows fetching recent runs for a conversation without scanning all run keys

4. Integrate into `streamAgentChat`:
   - Create Run at start of request
   - Update routing after `planToolsForMessage`
   - Append tool calls during streaming
   - Append evidence when memory is injected, scope is resolved, or tool results arrive
   - Finalize run when streaming completes or fails

5. Emit `run.completed` context-graph event with the full Run object (minus PII) for downstream analytics.

**Progress**: [x] Completed

### Phase 2: Typed Evidence System (Day 4-5)

**Goal**: Replace raw `systemPromptAddendum` string injection with typed, provenance-tracked evidence objects.

**Implementation**:

1. Create `src/chat/evidence.types.ts`:

```typescript
interface EvidenceItem {
  id: string;
  type: EvidenceType;
  source: EvidenceSource;
  content: string;
  confidence: number;                   // 0-1
  timestamp: number;
  metadata: Record<string, unknown>;
}

type EvidenceType = 'memory' | 'tool_result' | 'scope_memory' | 'retrieval' | 'user_context' | 'decision';

type EvidenceSource =
  | { kind: 'gateway_memory'; query: string }
  | { kind: 'tool'; toolName: string; toolCallId: string }
  | { kind: 'scope'; key: string }
  | { kind: 'retrieval'; meetingId?: string; query: string }
  | { kind: 'user'; userId: string };

interface EvidenceCollection {
  items: EvidenceItem[];
  maxConfidence: number;
  totalTokens: number;                 // Approximate token count for budget management
}
```

2. Create `src/chat/evidence-builder.ts`:

```typescript
class EvidenceBuilder {
  private items: EvidenceItem[] = [];

  addFromMemory(memoryResponse: MemoryInjectionResponse): this;
  addFromToolResult(toolName: string, toolCallId: string, result: unknown, confidence: number): this;
  addFromScopeMemory(scope: ConversationScopeMemory): this;
  addFromRetrieval(retrieval: MeetingRetrievalEvidenceResponse): this;

  // Build the evidence section for the system prompt
  buildPromptSection(): string;

  // Get the typed collection for Run.evidence
  getCollection(): EvidenceCollection;

  // Prune low-value items when total tokens exceed budget
  prune(maxTokens: number): this;
}
```

3. Replace current memory injection in `chat.service.ts`:

   **Before**:
   ```typescript
   const memory = await this.memoryClient.getMemory({ ... });
   const memoryAddendum = memory.systemPromptAddendum;
   systemPrompt += `\n\nKNOWN CONTEXT (use this to skip redundant tool calls):\n${memoryAddendum}`;
   ```

   **After**:
   ```typescript
   const evidenceBuilder = new EvidenceBuilder();
   const memory = await this.memoryClient.getMemory({ ... });
   evidenceBuilder.addFromMemory(memory);
   // ... later, after tool results:
   for (const toolCall of toolCalls) {
     evidenceBuilder.addFromToolResult(toolCall.name, toolCall.id, toolCall.result, 0.8);
   }
   evidenceBuilder.prune(MAX_EVIDENCE_TOKENS);
   systemPrompt += evidenceBuilder.buildPromptSection();
   run.evidence = evidenceBuilder.getCollection().items;
   ```

4. Evidence prompt format (structured, not raw text):

```
## Evidence (use this to skip redundant tool calls)

[Memory, confidence: 0.9]
- Alex Chen is an Engineering Lead
- Last discussed deployment pipeline on 2024-01-15
- Source: organizational context

[Tool result: getMyTasks, confidence: 0.95]
- 5 tasks assigned, 2 overdue (SAH-1, SAH-3)
- Source: task service

[Scope: Vercel project, confidence: 1.0]
- Project: collabute-meeting-service (proj_abc123)
- Source: conversation scope memory
```

**Progress**: [x] Completed

### Phase 3: Enhanced Scope Memory (Day 6)

**Goal**: Expand `ConversationScopeMemory` to track more resolved entities and support smarter context reuse.

**Implementation**:

1. Replace current `ConversationScopeMemory` in `pending-disambiguation.types.ts`:

```typescript
interface ConversationScopeMemory {
  vercel?: {
    teamId?: string;
    projectId?: string;
    projectName?: string;
    logType?: 'runtime' | 'build';
  };
  slack?: {
    channelId?: string;
    channelName?: string;
    threadTs?: string;
  };
  linear?: {
    teamId?: string;
    issueId?: string;
    issueKey?: string;        // e.g., "COL-123"
  };
  jira?: {
    issueKey?: string;
    projectId?: string;
  };
  task?: {
    taskId?: string;
    taskKey?: string;        // e.g., "SAH-1"
    taskTitle?: string;
  };
  meeting?: {
    meetingId?: string;
    meetingTitle?: string;
    meetingDate?: string;
  };
  calendar?: {
    eventId?: string;
    eventTitle?: string;
    eventDate?: string;
  };
  // General conversation context
  topics?: string[];           // Detected conversation topics
  lastIntent?: ChatIntent;    // Last resolved intent
  lastToolCalls?: string[];   // Last tools called
}
```

2. Auto-populate from tool results:
   - `getMyTasks` results → extract task key patterns (e.g., "SAH-1") for future "update that task" references
   - `getUpcomingCalendarEvents` → extract event IDs/titles
   - `getSlackConversations` → extract channel names
   - `getVercelProject` results → populate project details

3. Use in routing:
   - When `scope.linear.issueKey = 'COL-123'` and user says "update that issue", resolve the disambiguation proactively
   - When `scope.slack.channelName = '#general'` and user says "post to Slack", skip channel disambiguation

4. Persist scope with longer TTL (7 days instead of 24h) since it accumulates valuable context.

**Progress**: [x] Completed

### Phase 4: Conversation Summary (Day 7)

**Goal**: When conversation history exceeds 20 messages, summarize older turns instead of dropping them.

**Implementation**:

1. Create `src/chat/conversation-summary.ts`:

```typescript
interface ConversationSummary {
  topics: string[];
  decisions: string[];
  actionItems: string[];
  entities: EntityMap;
  turnCount: number;
}

interface EntityMap {
  tasks: Array<{ key: string; title: string; status: string }>;
  meetings: Array<{ id: string; title: string; date: string }>;
  people: Array<{ name: string; role: string }>;
  projects: Array<{ name: string; id: string }>;
}

async function summarizeHistory(
  messages: ConversationMessage[],
  model: string,
  aiService: VercelAiService,
): Promise<ConversationSummary>;
```

2. Strategy:
   - When `messages.length > 20`, take the oldest `N - 10` messages and summarize them
   - Keep the latest 10 messages verbatim
   - Prepend the summary as a system message: "Previous conversation summary: ..."
   - Use `gpt-5.4-mini` for summarization (fast, cheap)

3. Quality checks:
   - Never summarize a turn that contains a pending action preview or disambiguation prompt
   - Never summarize the most recent 5 turns (user may reference recent context)
   - Include entity extraction in the summary so the LLM can reference "SAH-1" even from summarized turns

4. Store summaries in Redis at `chat:summary:{conversationId}` with 24h TTL. Update on each new summarization.

**Progress**: [x] Completed

### Phase 5: Persistent Agent Memory (Day 8-9)

**Goal**: Store key information from conversations beyond the 24h Redis TTL, enabling cross-session memory.

**Implementation**:

1. Create `src/chat/agent-memory.types.ts`:

```typescript
interface AgentMemory {
  id: string;
  userId: string;
  organizationId: string;
  type: 'fact' | 'preference' | 'decision' | 'context';
  content: string;
  source: 'conversation' | 'meeting' | 'user_explicit';
  confidence: number;
  expiresAt?: string;               // ISO date, optional TTL
  createdAt: string;
  lastReferencedAt: string;
}

// What the agent "knows" about this user
interface UserContext {
  recentTasks: string[];             // Task keys
  recentMeetings: string[];          // Meeting IDs/titles
  preferredChannels: string[];       // Slack channels
  preferredProjects: string[];       // Vercel project names
  workPatterns: string[];            // "usually asks about deployments on Monday mornings"
}
```

2. Memory injection flow (enhanced from current `gateway-memory.client.ts`):
   - Current: Fetches `systemPromptAddendum: string` from gateway
   - New: Fetches `AgentMemory[]` from gateway, converts to typed `EvidenceItem[]`, injects via `EvidenceBuilder`
   - Backwards compatible: Gateway still returns `systemPromptAddendum` for legacy, but also returns `memories: AgentMemory[]`

3. Memory extraction from conversation:
   - After `run.completed`, extract memories using LLM call:
     - "Extract key facts, decisions, and preferences from this conversation"
   - Use structured output (Zod schema) for `AgentMemory[]`
   - Post to gateway's `POST /internal/context/memory/store` endpoint
   - This creates a feedback loop: conversations → memory extraction → future conversations

4. Memory retrieval strategy:
   - `high confidence` memories (≥ 0.8) are always injected
   - `medium confidence` memories (0.5-0.8) are injected when relevant to the current intent
   - `low confidence` memories (< 0.5) are injected only when explicitly relevant to the query

**Progress**: [x] Completed

### Phase 6: Debug/Replay Interface (Day 10)

**Goal**: Make run state inspectable and replayable for debugging and eval improvement.

**Implementation**:

1. Create internal API endpoints in `chat.controller.ts`:

```typescript
// Get a specific run (for debugging)
@Get('runs/:runId')
async getRun(@Param('runId') runId: string): Promise<Run>;

// Get recent runs for a conversation (for context)
@Get('conversations/:conversationId/runs')
async getConversationRuns(
  @Param('conversationId') conversationId: string,
  @Query('limit') limit: number = 10,
): Promise<Run[]>;

// Replay a run against current models (for eval testing)
@Post('runs/:runId/replay')
async replayRun(
  @Param('runId') runId: string,
  @Body() options: { model?: string; intent?: ChatIntent },
): Promise<Run>;
```

2. All endpoints are `@RequireRoles('owner', 'admin')` gated and marked `@InternalOnly()` (only accessible via internal auth).

3. Replay flow:
   - Fetch original Run by ID
   - Create new Run with same `input.message` and `input.history`
   - Optionally override `model` or `intent` for regression testing
   - Compare new Run's routing, tool calls, and response with original
   - Return both Runs for side-by-side comparison

4. Desktop integration:
   - Admin panel shows recent runs per conversation
   - Click on a run to see full trace: routing decisions, tool calls, evidence, response
   - "Replay" button to test changes after model or prompt updates

**Progress**: [x] Completed

---

## Data Flow Summary

### Before (Current)

```
User message
  → Casual guard (short-circuit?)
  → Route plan (intent, tools)
  → Build system prompt (string concatenation)
  → Inject memory (systemPromptAddendum string)
  → Stream with tools
  → Response guard (fallback?)
  → Save history (Redis, trimmed to 20 messages)
  → Save scope memory (Redis, 24h TTL)
  → PostHog trace event
```

### After (Proposed)

```
User message
  → Create Run (Redis, status: 'routing')
  → Casual guard (short-circuit?)
  → Route plan → Update Run.routing
  → Build system prompt
  → Inject evidence via EvidenceBuilder (typed, provenance-tracked)
  → Stream with tools → Append ToolCallRecords to Run
  → Response guard
  → Finalize Run (status: 'completed')
  → Save history (Redis, trimmed + summarized)
  → Save/enhance scope memory (expanded, 7d TTL)
  → Extract memories → Store in gateway
  → Publish run.completed context-graph event
  → PostHog trace event (with runId)
```

## Token Budget

| Context Source | Current Approx. | Target | Notes |
|---------------|-----------------|--------|-------|
| System prompt | ~3000 tokens | ~3000 | Keep stable, move evidence out of prompt |
| Evidence (memory) | ~500 tokens (unstructured) | ~800 tokens (structured) | Better provenance but slightly more tokens |
| Conversation history | ~4000 tokens (20 messages × ~200 avg) | ~6000 tokens (summary + 10 verbatim) | Better coverage with summaries |
| Tool results | ~2000 tokens | ~2000 | Same, but now tracked in Run |
| Total per turn | ~9500 tokens | ~11800 tokens | 24% increase for much better context |
| Model context window | 128K tokens | 128K tokens | Plenty of headroom |

## Redundancy and Recovery

- **Redis down**: Run creation fails gracefully. Chat continues without run tracking. History falls back to request-only context (no prior conversation). Scope memory is lost but conversation still works.
- **Gateway memory down**: Already handled with fallback to empty string. With EvidenceBuilder, falls back to empty evidence collection.
- **Summarization LLM fails**: Fall back to current behavior (trim to last 20 messages). No data loss, just less context.
- **Run corruption**: Each phase writes independently. A partial run (e.g., routing completed but streaming failed) is still valuable for debugging.

## Migration Strategy

1. **Phase 1-2**: Add Run and Evidence types alongside existing flow. No breaking changes. New code runs in parallel, storing data in Redis without affecting the streaming response.
2. **Phase 3**: Replace `ConversationScopeMemory` in place. Same Redis key, expanded type. Backwards-compatible since new fields are optional.
3. **Phase 4**: Add summarization behind a feature flag. A/B test summarized vs. truncated history before full rollout.
4. **Phase 5**: Agent memory is additive. Gateway already has the memory endpoint; we're just making it typed and adding extraction.
5. **Phase 6**: Debug/replay endpoints are purely additive. No existing behavior changes.

Each phase can be deployed independently. No big-bang migration required.
