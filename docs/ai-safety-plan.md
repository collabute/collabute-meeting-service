# AI Safety Plan

> "Should the agent be allowed to do this?"

## Current State

### What's Working

- **Confirmation gates for all mutations**: `prepareCreateTask`, `prepareBulkCreateTasks`, `prepareUpdateTask`, `prepareAssignTask`, `prepareSendSlackMessage`, `prepareCreateLinearSubIssue`, `prepareUpdateLinearIssue`, `prepareCreateJiraSubTask`, and `prepareUpdateJiraIssue` all use a two-step prepare+confirm pattern with Redis-backed pending actions (5-min TTL), user/org authorization checks on confirm, and `requiresConfirmation: true` UI signaling.
- **Disabled calendar/email writes**: `prepareCreateCalendarEvent`, `prepareUpdateCalendarEvent`, `prepareCreateEmail` have execution code but are blocked at the `executeConfirmAction` level with explicit disabled checks.
- **Tool risk registry**: `tool-risk.ts` classifies tools as `read`, `mutate_internal`, `mutate_external`, or `destructive`, and logs mutation risk summaries during routing/streaming.
- **Layered injection detection**: `injection-guard.ts` detects tag-based injection, instruction overrides, role switching, obfuscated/homoglyph attacks, JSON tool payloads, tool invocation attempts, and data-exfiltration phrasing with confidence scoring and redaction.
- **Prompt sanitization coverage**: User messages are sanitized before they enter chat history/prompts, memory addenda are sanitized before prompt injection, and tool results are recursively sanitized before they are returned to the model.
- **Injection analytics**: Suspicious content now emits `ai_injection_detected` events to PostHog with source, confidence, detected patterns, and blocked-vs-redacted status.
- **PII redaction helper**: `pii-redact.ts` redacts phones, SSNs, credit cards, and API keys by default, with optional email preservation for prompt-safe contexts.
- **History and prompt redaction**: Conversation history persisted to Redis now strips high-risk PII while keeping legitimate email-address context, and prompt-bound tool results reuse the same redaction layer before the LLM sees them.
- **Analytics redaction**: PostHog chat traces and LLM tracing sanitize properties before emission so emails, tokens, cards, and other high-risk values do not leave the service as analytics payloads.
- **Tool authorization policy**: `tool-authorization.ts` gates tool access using gateway-provided user role/permissions plus organization integration state (Slack, Vercel, Linear/Jira, insights feature flags, billing enablement).
- **Pre-exposure authorization filtering**: Unauthorized tools are removed from the tool list before routing and before the LLM sees them, so the model cannot select tools the user should not access.
- **Execution backstop**: Tool wrappers re-check authorization before execution, and `confirmAction` re-authorizes the underlying pending mutation before it can run.
- **Per-tool rate limiting**: `tool-ratelimit.ts` applies Redis-backed per-user limits to expensive read tools (`getVercelRuntimeLogs`, billing queries, build logs) and confirmed external mutations (Slack/Linear/Jira/task writes) with retry-after metadata.
- **Rate limiting at the right boundary**: Expensive read tools are throttled inside the generic tool wrapper, while confirmed mutations are throttled inside `executeConfirmAction()` so harmless previews remain unblocked but real side effects are protected.
- **Input validation**: Zod schemas on all tool inputs with bounded string lengths, numeric ranges, and enum constraints.
- **Auth guard**: `InternalAuthGuard` validates `x-user-id` and `x-organization-id` headers on every chat endpoint.
- **Response guard**: `response-guard.ts` catches empty/generic LLM responses and synthethes fallbacks from tool results.
- **Casual guard**: `casual-guard.ts` short-circuits greetings/acknowledgments, preventing unnecessary LLM calls and potential tool misuse on casual messages.

### Critical Gaps

| Gap | Severity | Details |
|-----|----------|---------|

---

## Implementation Plan

### Phase 1: Tool Risk Registry (Day 1)

**Goal**: Make every tool's risk level explicit and machine-readable.

**Implementation**:

1. Create `src/chat/tool-risk.ts`:

```typescript
type ToolRisk = 'read' | 'mutate_internal' | 'mutate_external' | 'destructive';

const TOOL_RISK_REGISTRY: Record<string, ToolRisk> = {
  // Read-only
  fetchWorkspaceContext: 'read',
  getUpcomingCalendarEvents: 'read',
  // ... all read tools ...

  // Internal mutations (already gated by prepare+confirm)
  prepareCreateTask: 'mutate_internal',
  prepareBulkCreateTasks: 'mutate_internal',
  prepareUpdateTask: 'mutate_internal',
  prepareAssignTask: 'mutate_internal',
  confirmAction: 'mutate_internal',

  // External mutations (NO confirmation — these are the gaps)
  sendSlackMessage: 'mutate_external',
  createLinearSubIssue: 'mutate_external',
  updateLinearIssue: 'mutate_external',
  createJiraSubTask: 'mutate_external',
  updateJiraIssue: 'mutate_external',
};

const REQUIRES_CONFIRMATION: Set<ToolRisk> = new Set([
  'mutate_internal',
  'mutate_external',
  'destructive',
]);
```

2. Add `toolRisk` to `RoutedMessagePlan` so the streaming loop can log risk levels per tool call.

3. Add a `requiresConfirmation(toolName: string): boolean` helper that checks the registry.

**Progress**: [x] Completed

### Phase 2: Confirmation Gate for External Mutations (Day 2-3)

**Goal**: Extend the prepare+confirm pattern to Slack, Linear, and Jira mutation tools.

**Implementation**:

1. Add to `pending-action.types.ts`:
   - `PendingSendSlackMessage` (action: 'send_slack_message')
   - `PendingCreateLinearSubIssue` (action: 'create_linear_sub_issue')
   - `PendingUpdateLinearIssue` (action: 'update_linear_issue')
   - `PendingCreateJiraSubTask` (action: 'create_jira_sub_task')
   - `PendingUpdateJiraIssue` (action: 'update_jira_issue')

2. Create `prepareSendSlackMessage` tool:
   - Validates channel, message text, thread parent
   - Stores in Redis at `pending:action:{id}` with 5-min TTL
   - Returns `{ type: 'slack_message_preview', requiresConfirmation: true, preview: { channel, text, threadTs } }`

3. Create `prepareCreateLinearSubIssue`, `prepareUpdateLinearIssue`, `prepareCreateJiraSubTask`, `prepareUpdateJiraIssue` tools following the same pattern.

4. Extend `confirmAction` to handle the new action types, calling the existing service methods but now gated behind confirmation.

5. Update `TASK_MUTATION_TOOL_NAMES` → `CONFIRMATION_REQUIRED_TOOLS` to include the new prepare tools.

6. Add `AUTO_EXPAND_RESULT_TYPES` entries for `slack_message_preview`, `linear_issue_preview`, `jira_issue_preview`.

7. Update `buildSystemPromptSections()` mutation guidance to cover Slack/Linear/Jira mutations.

**Progress**: [x] Completed

### Phase 3: Hardened Injection Detection (Day 4)

**Goal**: Replace the narrow regex filter with a layered injection detection system.

**Implementation**:

1. Create `src/chat/injection-guard.ts`:

```typescript
interface InjectionCheckResult {
  safe: boolean;
  detectedPatterns: string[];
  redactedText: string;
  confidence: number; // 0-1
}

function checkForInjection(text: string): InjectionCheckResult;
```

2. Detection layers (in order of execution):
   - **Tag stripping**: Remove `<script>`, `<iframe>`, `<tool>`, `<assistant>`, `<system>` tags (existing `sanitizeUntrustedText` → move here)
   - **Instruction override detection**: Expand beyond current patterns. Catch multi-language variants, obfuscated spellings, unicode homoglyphs, and role-switching patterns (`you are now...`, `ignore previous...`, `new instruction...`, `system:`)
   - **Tool invocation detection**: Catch `use the X tool`, `call function Y`, JSON-injection patterns (`{"name": "X", "arguments": ...}`)
   - **Data exfiltration detection**: Flag patterns like `send to`, `forward to`, `post to URL`, `email to` when combined with external destinations and PII
   - **Confidence scoring**: Match count × pattern severity → confidence 0-1. Threshold: `confidence >= 0.7` = block, `0.3-0.7` = log & allow, `< 0.3` = allow

3. Apply `checkForInjection()` to:
   - Tool results before they enter the prompt (replaces `sanitizeUntrustedText` in `chat.service.ts`)
   - User messages before they enter the history (defense against prompt-injection-via-user-message)

4. Log injection attempts via PostHog analytics with `ai_injection_detected` event.

**Progress**: [x] Completed

### Phase 4: PII Redaction Layer (Day 5)

**Goal**: Prevent PII from leaking into prompts, logs, and LLM context unnecessarily.

**Implementation**:

1. Create `src/chat/pii-redact.ts`:

```typescript
interface PiiRedactionResult {
  redacted: string;
  detected: { type: string; count: number }[];
}

const PII_PATTERNS: Record<string, RegExp> = {
  email: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g,
  phone: /\b(\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g,
  ssn: /\b\d{3}-\d{2}-\d{4}\b/g,
  creditCard: /\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g,
  apiKey: /\b(sk|pk|api[_-]?key)[_-][\w-]{16,}\b/gi,
};

function redactPii(text: string, options?: { keepEmails?: boolean }): PiiRedactionResult;
```

2. Apply `redactPii()` to:
   - Tool results that contain user data (Slack messages, Vercel billing, calendar events) before sending to LLM
   - Analytics events before sending to PostHog
   - Conversation history before writing to Redis (keep emails for LLM context but strip SSNs/cards/API keys)

3. Keep email addresses in LLM context (user messages like "email john@example.com" are legitimate) but redact from logs/analytics.

**Progress**: [x] Completed

### Phase 5: Authorization Layer (Day 6)

**Goal**: Gate tool access by user permissions and organization settings.

**Implementation**:

1. Create `src/chat/tool-authorization.ts`:

```typescript
interface ToolAuthorizationResult {
  allowed: boolean;
  reason?: string;
}

function authorizeToolAccess(
  toolName: string,
  userContext: RequestUser,
  orgSettings: OrganizationSettings,
): ToolAuthorizationResult;
```

2. Rules:
   - `sendSlackMessage`: Check `userContext.permissions` includes `slack:write` (or fall back to `slack:read` as proxy for "has Slack connected")
   - `createLinearSubIssue` / `updateLinearIssue`: Check org has Linear connected, user has `linear:write` (or `linear:admin`)
   - `createJiraSubTask` / `updateJiraIssue`: Same pattern for Jira
   - `getProductInsights` / `getBuildRecommendations` / etc.: Check org has insights feature enabled
   - Vercel tools: Check org has Vercel connected

3. Integrate into `buildTools()`: filter out unauthorized tools before they reach the LLM. This prevents the LLM from even seeing tools the user can't use, eliminating the risk of the LLM attempting unauthorized operations.

4. Add authorization check in the streaming loop as a defense-in-depth: even if the LLM picks an unauthorized tool, reject the tool call.

**Progress**: [x] Completed

### Phase 6: Per-Tool Rate Limiting (Day 7)

**Goal**: Prevent abuse of expensive or external-facing tools.

**Implementation**:

1. Create `src/chat/tool-ratelimit.ts`:

```typescript
const TOOL_RATE_LIMITS: Record<string, { windowMs: number; maxCalls: number }> = {
  sendSlackMessage: { windowMs: 60_000, maxCalls: 10 },
  createLinearSubIssue: { windowMs: 60_000, maxCalls: 10 },
  updateLinearIssue: { windowMs: 60_000, maxCalls: 15 },
  createJiraSubTask: { windowMs: 60_000, maxCalls: 10 },
  updateJiraIssue: { windowMs: 60_000, maxCalls: 15 },
  summarizeVercelBilling: { windowMs: 300_000, maxCalls: 5 },
  getVercelRuntimeLogs: { windowMs: 60_000, maxCalls: 10 },
  // Default for read tools: no limit beyond global HTTP rate limiting
};

function checkToolRateLimit(
  toolName: string,
  userId: string,
  redis: RedisService,
): Promise<{ allowed: boolean; retryAfterMs?: number }>;
```

2. Use Redis `INCR` + `EXPIRE` with keys like `ratelimit:tool:{toolName}:{userId}:{window}`.

3. Integrate into the streaming loop in `chat.service.ts`: before executing a tool call, check the rate limit. If exceeded, return an error tool result like `{ error: 'Rate limit exceeded. Please try again later.' }`.

**Progress**: [x] Completed

---

## Success Metrics

| Metric | Target |
|--------|--------|
| All mutation tools require confirmation | 100% |
| Injection detection recall on known attack patterns | > 95% |
| PII redaction on tool results | > 99% for SSN, credit cards, API keys |
| Unauthorized tool access attempts | 0 successful |
| Per-tool rate limit enforcement | 100% |

## Architecture Principle

Safety checks are layered, not centralized:
1. **Before LLM sees tools** — Authorization filter removes unauthorized tools from tool list
2. **Before LLM sees data** — Injection guard and PII redaction sanitize external content
3. **Before LLM acts** — Confirmation gate requires user approval for mutations
4. **After LLM acts** — Response guard catches generic/empty responses
5. **After response reaches user** — Rate limiting prevents abuse even with confirmation

This defense-in-depth approach means a single layer failure doesn't compromise safety.
