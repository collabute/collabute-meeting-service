import { type ToolDefinition, PosthogAnalyticsService, type ToolExecuteOptions } from '../ai';
import type { UserContext } from './chat.types';
import { type OrganizationToolSettings, authorizeToolAccess } from './tool-authorization';
import type { ChatToolSessionContext } from './chat-service.types';
import { redactMeetingTranscriptTracePayload } from './chat-meeting-context';
import {
  COMPANY_BRAIN_TOOL_NAMES,
  redactCompanyBrainTracePayload,
  companyBrainReadUnavailable,
  executePrepareCompanyBrainCorrection,
  executePrepareCompanyBrainRemoval,
} from './chat-company-brain';
import {
  BROWSER_TOOL_NAME_SET,
  redactBrowserTracePayload,
  buildConnectChromeTool,
  buildBrowserTools,
  SHORT_RUN_BROWSER_WAIT_MS,
  LONG_RUNNING_BROWSER_TOOLS,
  type BrowserToolName,
} from './client-tools';
import { MemoryWriteGuard } from './memory-write-guard';
import {
  NOTIFY_USER_TOOL_NAME,
  createNotifyUserGuard,
  NOTIFY_USER_DESCRIPTION,
  notifyUserInputSchema,
  executeNotifyUser,
} from './notify-user-tool';
import { checkToolRateLimit } from './tool-ratelimit';
import { sanitizeUnknownForPrompt } from './chat-sanitize';
import {
  executePrepareConnectorToolCall,
  sanitizeConnectorPreviewArgumentsForModel,
  executePrepareCreateNotionPage,
  executePrepareUpdateNotionPage,
  connectorPreviewRecord,
} from './chat-prepare-actions';
import type { JsonValue } from '../ai/vercel-ai.service';
import { summarizeError } from '../ai/posthog-privacy';
import { FLOW_MEMORY_WRITE_TOOL_NAMES } from '../common/clients/mcp-memory-tools';
import { z } from 'zod';
import {
  executeCalendarTool,
  executeMeetingsTool,
  executeMeetingSummaryTool,
  executeSearchMeetingsTool,
} from './chat-read-tools';
import { extractNamedEventSubject, omitUnrelatedMeetingBrief } from './named-subject';
import {
  ADD_MEETING_NOTE_DESCRIPTION,
  addMeetingNoteInputSchema,
  executeAddMeetingNote,
} from './chat-meeting-notes';
import {
  executePrepareCreateSchedule,
  executePrepareUpdateCalendarEvent,
  executePrepareDeleteCalendarEvent,
  executeListBookingEventTypes,
  executeGetBookingAvailableTimes,
  executePrepareCreateSchedulingLink,
  executePrepareBookMeeting,
} from './chat-calendar-actions';
import { PREPARE_IMPLEMENT_TASK_DESCRIPTION } from './implementation-prepare';
import { CODING_AGENT_PROVIDERS } from './pending-action.types';
import {
  executeListVercelTeamsTool,
  executeListVercelProjectsTool,
  executeGetVercelProjectTool,
  executeListVercelDeploymentsTool,
  executeGetVercelDeploymentTool,
  executeGetVercelDeploymentBuildLogsTool,
  executeGetVercelRuntimeLogsTool,
  isVercelBillingChatEnabled,
  normalizeBillingWindow,
  executeGetVercelBillingChargesTool,
  executeSummarizeVercelBillingTool,
  executeFindVercelBillingOptimizationGapsTool,
  executeGetVercelAccessLinkTool,
  executeFetchVercelUrlTool,
} from './chat-vercel-tools';
import {
  executeProductInsightsTool,
  executeBuildRecommendationsTool,
  executeSearchFeedbackTool,
  executeGetFeedbackTool,
  executePainPointTool,
  executeFeatureRequestTool,
} from './chat-product-insights-tools';
import { buildMacAgentTools } from './mac-agent-tools';
import { buildMacControlTools, redactMacTracePayload } from './mac-control-tools';
import { MAC_TOOL_NAME_SET } from './client-tools/mac-control';
import { prepareMacAction } from './chat-mac-actions';
import { buildCloudBrowserTools } from '../agent-sandbox/cloud-browser.tools';
import { prepareCloudBrowserClick } from './chat-browser-clicks';
import {
  CHAT_ARTIFACT_KINDS,
  type ChatArtifactSummary,
  toArtifactToolModelOutput,
} from './artifacts/artifact.types';
import { createId } from '@paralleldrive/cuid2';
import { isConnectorWriteToolName } from '../common/clients/mcp-connector-tools';
import type { ChatService } from './chat.service';

/**
 * The chat agent's tool set: every tool definition (name, description, input
 * schema, executor), the span/authorization/rate-limit/memory-guard wrapper
 * around each, and the per-organization filter. Split out of ChatService.
 */

// Keep model-facing schemas within the JSON Schema subset accepted by OpenAI-compatible
// providers. Strict email validation still happens at the executor boundary.
export const LLM_EMAIL_SCHEMA = z.string().trim().min(3).max(254);

/**
 * Tool results are sanitized for the prompt, which can redact text inside a
 * connector preview's arguments. The card must show exactly what will run on
 * confirm (the stored arguments), so a connector write's preview keeps its
 * arguments as prepared. The model still gets them sanitized, through the
 * connector tools' toModelOutput. Any other tool's output stays sanitized,
 * whatever its shape.
 */
export function withUnsanitizedConnectorPreviewArguments<T>(
  toolName: string,
  raw: unknown,
  sanitized: T,
): T {
  if (!isConnectorWriteToolName(toolName)) return sanitized;
  const preview = connectorPreviewRecord(raw);
  const sanitizedPreview = connectorPreviewRecord(sanitized);
  if (!preview || !sanitizedPreview) return sanitized;
  return { ...sanitizedPreview, arguments: preview.arguments } as T;
}

export function createToolAuthorizationErrorResult(
  toolName: string,
  reason?: string,
): Record<string, unknown> {
  return {
    type: 'tool_authorization_error',
    toolName,
    unauthorized: true,
    error: reason ?? `You are not authorized to use ${toolName}.`,
  };
}

export function createToolRateLimitErrorResult(
  toolName: string,
  retryAfterMs?: number,
): Record<string, unknown> {
  const retryAfterSeconds = retryAfterMs ? Math.ceil(retryAfterMs / 1000) : undefined;
  return {
    type: 'tool_rate_limit_error',
    toolName,
    rateLimited: true,
    retryAfterMs,
    error:
      retryAfterSeconds && retryAfterSeconds > 0
        ? `Rate limit exceeded for ${toolName}. Please try again in ${retryAfterSeconds}s.`
        : `Rate limit exceeded for ${toolName}. Please try again later.`,
  };
}

export function filterAuthorizedTools(
  tools: Record<string, ToolDefinition>,
  userContext: UserContext,
  orgSettings?: OrganizationToolSettings,
): Record<string, ToolDefinition> {
  if (!orgSettings) {
    return tools;
  }

  const authorizedEntries = Object.entries(tools).filter(
    ([toolName]) => authorizeToolAccess(toolName, userContext, orgSettings).allowed,
  );

  return Object.fromEntries(authorizedEntries);
}

/**
 * Build tools for AI to use
 */
export function buildTools(
  svc: ChatService,
  userContext: UserContext,
  trace?: ReturnType<PosthogAnalyticsService['createTrace']>,
  sessionContext?: ChatToolSessionContext,
  authorizationSettings?: OrganizationToolSettings,
): Record<string, ToolDefinition> {
  // Helper to wrap tool execution with PostHog span
  const redactTracePayload = (toolName: string, payload: unknown): unknown =>
    COMPANY_BRAIN_TOOL_NAMES.has(toolName)
      ? redactCompanyBrainTracePayload(payload)
      : BROWSER_TOOL_NAME_SET.has(toolName)
        ? redactBrowserTracePayload(payload)
        : MAC_TOOL_NAME_SET.has(toolName)
          ? redactMacTracePayload(payload)
          : redactMeetingTranscriptTracePayload(toolName, payload);
  const unattended = Boolean(sessionContext?.backgroundJobId || sessionContext?.unattended);
  // Mac actions the desktop held for the user's OK during this turn.
  const macHeldThisTurn = new Set<string>();
  // This turn's memory writes: refused once outside content reached the model.
  const memoryGuard = new MemoryWriteGuard({
    taintedBy: sessionContext?.untrustedInput ?? null,
    taintPersists: sessionContext?.untrustedInputPersists ?? false,
    confirmElsewhere: sessionContext?.untrustedInputConfirmElsewhere,
    unattended,
    memoryIndex: sessionContext?.memoryIndexNames ?? null,
  });
  const wrapWithSpan = <T>(
    toolName: string,
    fn: (args: unknown, options?: ToolExecuteOptions) => Promise<T>,
  ) => {
    return async (args: unknown, options?: ToolExecuteOptions): Promise<T> => {
      const span = trace?.span({
        name: `tool:${toolName}`,
        input: redactTracePayload(toolName, args),
      });
      try {
        if (authorizationSettings) {
          const authorization = authorizeToolAccess(toolName, userContext, authorizationSettings);
          if (!authorization.allowed) {
            const unauthorizedResult = createToolAuthorizationErrorResult(
              toolName,
              authorization.reason,
            ) as T;
            span?.end({ output: unauthorizedResult, statusMessage: 'tool_unauthorized' });
            return unauthorizedResult;
          }
        }

        const memoryRefusal = memoryGuard.check(toolName, args);
        if (memoryRefusal) {
          span?.end({ output: memoryRefusal, statusMessage: `memory_${memoryRefusal.reason}` });
          return memoryRefusal as T;
        }

        // notifyUser counts toward its limit only once its input is valid.
        const rateLimit =
          toolName === NOTIFY_USER_TOOL_NAME
            ? { allowed: true }
            : await checkToolRateLimit(toolName, userContext.userId, svc.redis);
        if (!rateLimit.allowed) {
          const rateLimitedResult = createToolRateLimitErrorResult(
            toolName,
            rateLimit.retryAfterMs,
          ) as T;
          span?.end({ output: rateLimitedResult, statusMessage: 'rate_limited' });
          return rateLimitedResult;
        }

        // Its output (or error) reaches the model: later memory writes need the user.
        let raw: T;
        try {
          raw = await fn(args, options);
        } catch (error) {
          memoryGuard.noteToolOutput(toolName, args, { failed: true });
          throw error;
        }
        memoryGuard.noteToolOutput(toolName, args, { result: raw });
        const result = sanitizeUnknownForPrompt(svc, raw, {
          source: `tool_result:${toolName}`,
          userContext,
          traceId: trace?.id,
        });
        span?.end({ output: redactTracePayload(toolName, result) });
        return withUnsanitizedConnectorPreviewArguments(toolName, raw, result);
      } catch (error) {
        span?.end({ output: null, statusMessage: summarizeError(error) });
        throw error;
      }
    };
  };

  const rawPosthogTools = svc.mcpToolBridge.buildPosthogTools({
    ...userContext,
    posthogProjectId: sessionContext?.posthogProjectId,
  });
  const posthogTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawPosthogTools)) {
    posthogTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
    };
  }

  const rawGithubTools = svc.mcpToolBridge.buildGithubTools(userContext);
  const githubTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawGithubTools)) {
    githubTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
    };
  }

  const rawNotionTools = svc.mcpToolBridge.buildNotionTools(userContext);
  const notionTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawNotionTools)) {
    notionTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
    };
  }

  const rawGmailTools = svc.mcpToolBridge.buildGmailTools(userContext);
  const gmailTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawGmailTools)) {
    gmailTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
    };
  }

  // The user's remote MCP connector tools (Linear), listed by the gateway in
  // resolveOrganizationToolSettings. Writes only prepare a pending action.
  const rawConnectorTools = svc.mcpToolBridge.buildConnectorTools(
    userContext,
    authorizationSettings?.connectorTools ?? [],
    (descriptor, args, context) =>
      executePrepareConnectorToolCall(svc, userContext, descriptor, args, context),
  );
  const connectorTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawConnectorTools)) {
    connectorTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
      // The preview card shows the exact arguments that will run; the model
      // gets them sanitized like every other tool result.
      toModelOutput: (output) =>
        sanitizeConnectorPreviewArgumentsForModel(svc, output) as JsonValue,
    };
  }

  // The gateway's memory tools; they only touch the user's own memories, so
  // writes run without prepare + confirm, behind memoryGuard. Unattended runs
  // only read them.
  const rawMemoryTools = svc.mcpToolBridge.buildMemoryTools(
    userContext,
    (authorizationSettings?.memoryTools ?? []).filter(
      (tool) => !unattended || !FLOW_MEMORY_WRITE_TOOL_NAMES.has(tool.toolName),
    ),
  );
  const memoryTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawMemoryTools)) {
    memoryTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
    };
  }

  const rawWebSearchTools = svc.webSearchClient.buildWebSearchTools();
  const webSearchTools: Record<string, ToolDefinition> = {};
  for (const [toolName, tool] of Object.entries(rawWebSearchTools)) {
    webSearchTools[toolName] = {
      ...tool,
      execute: wrapWithSpan(toolName, tool.execute),
    };
  }

  const pastedSourceSummary =
    sessionContext?.pastedTexts?.map((source) => `${source.index}="${source.label}"`).join(', ') ||
    'none';

  const tools: Record<string, ToolDefinition> = {
    prepareCompanyBrainIngestion: {
      description:
        `Prepare an organization-wide company-brain import for explicit user confirmation. ` +
        `Use this when the user asks to remember, import, ingest, or add pasted material to the company brain. ` +
        `Prefer sourcePartIndex over repeating transcript content; this request contains ${sessionContext?.pastedTexts?.length ?? 0} pasted source part(s), indexed from 0. Never claim the source was stored until confirmAction succeeds. ` +
        `Available pasted sources: ${pastedSourceSummary}.`,
      inputSchema: z.object({
        title: z.string().trim().min(1).max(300).describe('Human-readable source title'),
        sourcePartIndex: z
          .number()
          .int()
          .min(0)
          .max(2)
          .optional()
          .describe('Zero-based pasted-text source index. Prefer this for pasted transcripts.'),
        content: z
          .string()
          .max(250_000)
          .optional()
          .describe('Inline source content only when no pasted-text source is available'),
        sourceType: z
          .enum(['meeting_transcript', 'document', 'notes', 'pasted_text'])
          .default('pasted_text'),
        sourceRef: z.string().trim().min(1).max(1000).optional(),
        meetingId: z.string().trim().min(1).optional(),
        tags: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
        idempotencyKey: z.string().trim().min(1).max(200).optional(),
      }),
      execute: wrapWithSpan('prepareCompanyBrainIngestion', (args: unknown) =>
        svc.executePrepareCompanyBrainIngestion(
          userContext,
          args as Record<string, unknown>,
          sessionContext,
        ),
      ),
    },

    searchCompanyBrain: {
      description:
        'Search approved organization-wide company-brain sources. Returns cited source/chunk matches; use for questions about imported transcripts, notes, or documents.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(10_000),
        limit: z.number().int().min(1).max(20).default(8),
      }),
      execute: wrapWithSpan('searchCompanyBrain', async (args: unknown) => {
        const input = args as { query: string; limit: number };
        try {
          const result = await svc.gatewayMemory.searchCompanyBrain({
            organizationId: userContext.organizationId,
            query: input.query,
            limit: input.limit,
          });
          return { type: 'company_brain_search', ...result };
        } catch (error) {
          return companyBrainReadUnavailable(svc, 'company_brain_search', error, { results: [] });
        }
      }),
    },

    getCompanyBrainSource: {
      description:
        'Read one approved company-brain source by sourceId with bounded chunk pagination. Use after searchCompanyBrain when exact source text is needed.',
      inputSchema: z.object({
        sourceId: z.string().trim().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(20).default(10),
      }),
      execute: wrapWithSpan('getCompanyBrainSource', async (args: unknown) => {
        const input = args as { sourceId: string; offset: number; limit: number };
        try {
          return {
            type: 'company_brain_source',
            ...(await svc.gatewayMemory.getCompanyBrainSource({
              organizationId: userContext.organizationId,
              ...input,
            })),
          };
        } catch (error) {
          return companyBrainReadUnavailable(svc, 'company_brain_source', error, { chunks: [] });
        }
      }),
    },

    listCompanyBrainImports: {
      description:
        'List company-brain imports and their ingestion metadata without returning full contents.',
      inputSchema: z.object({
        status: z.enum(['ready', 'removed']).optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      execute: wrapWithSpan('listCompanyBrainImports', async (args: unknown) => {
        const input = args as {
          status?: 'ready' | 'removed';
          offset: number;
          limit: number;
        };
        return {
          type: 'company_brain_imports',
          ...(await svc.gatewayMemory.listCompanyBrainSources({
            organizationId: userContext.organizationId,
            ...input,
          })),
        };
      }),
    },

    getCompanyBrainIngestionStatus: {
      description:
        'Get authoritative ingestion status, counts, version, and provenance for one company-brain source.',
      inputSchema: z.object({
        sourceId: z.string().trim().min(1),
      }),
      execute: wrapWithSpan('getCompanyBrainIngestionStatus', async (args: unknown) => {
        const { sourceId } = args as { sourceId: string };
        const source = await svc.gatewayMemory.getCompanyBrainSource({
          organizationId: userContext.organizationId,
          sourceId,
          offset: 0,
          limit: 1,
        });
        const { chunks: _chunks, ...status } = source;
        return { type: 'company_brain_status', ...status };
      }),
    },

    prepareCompanyBrainCorrection: {
      description: `Prepare replacement content or metadata for an existing company-brain source. Requires explicit confirmation and preserves the same sourceId with a new version. Prefer sourcePartIndex; this request contains ${sessionContext?.pastedTexts?.length ?? 0} pasted source part(s).`,
      inputSchema: z.object({
        sourceId: z.string().trim().min(1),
        title: z.string().trim().min(1).max(300).optional(),
        sourcePartIndex: z.number().int().min(0).max(2).optional(),
        content: z.string().max(250_000).optional(),
        tags: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
      }),
      execute: wrapWithSpan('prepareCompanyBrainCorrection', (args: unknown) =>
        executePrepareCompanyBrainCorrection(
          svc,
          userContext,
          args as Record<string, unknown>,
          sessionContext,
        ),
      ),
    },

    prepareCompanyBrainRemoval: {
      description:
        'Prepare removal of one exact company-brain source. This is destructive and always requires explicit confirmation.',
      inputSchema: z.object({
        sourceId: z.string().trim().min(1),
      }),
      execute: wrapWithSpan('prepareCompanyBrainRemoval', (args: unknown) =>
        executePrepareCompanyBrainRemoval(
          svc,
          userContext,
          String((args as Record<string, unknown>).sourceId ?? ''),
        ),
      ),
    },

    getUpcomingCalendarEvents: {
      description:
        'Get upcoming calendar events (titles, times, attendees, links). Use when the user asks about upcoming schedule or next events.',
      inputSchema: z.object({
        hoursAhead: z
          .number()
          .min(1)
          .max(168)
          .default(48)
          .describe('Time window in hours to fetch events for'),
      }),
      execute: wrapWithSpan('getUpcomingCalendarEvents', async (args: unknown) => {
        const { hoursAhead } = args as { hoursAhead: number };
        const cacheKey = `tool:calendar:upcoming:${userContext.userId}:${hoursAhead}`;
        return svc.getCachedOrExecute(cacheKey, 60, () =>
          executeCalendarTool(svc, userContext, hoursAhead),
        );
      }),
    },

    getCalendarEventsForDate: {
      description:
        'Get calendar events for a specific date (today, tomorrow, yesterday, or YYYY-MM-DD). Use when the user asks about a specific day.',
      inputSchema: z.object({
        date: z.string().optional().describe('ISO date (YYYY-MM-DD). Defaults to today.'),
      }),
      execute: wrapWithSpan('getCalendarEventsForDate', async (args: unknown) => {
        const { date } = args as { date?: string };
        const cacheKey = `tool:calendar:${userContext.userId}:${date || 'today'}`;
        return svc.getCachedOrExecute(cacheKey, 60, () =>
          svc.executeCalendarDateTool(userContext, date),
        );
      }),
    },

    getRecentMeetings: {
      description:
        'Get recent Collabute-recorded meetings (titles, dates, participants) as evidence. Use for recaps, wraps, and status reports — always write the requested answer from the results; never treat the meeting list as the reply.',
      inputSchema: z.object({
        limit: z.number().min(1).max(10).default(5).describe('Number of meetings to return'),
      }),
      execute: wrapWithSpan('getRecentMeetings', async (args: unknown) => {
        const { limit } = args as { limit: number };
        const cacheKey = `tool:meetings:recent:${userContext.userId}:${limit}`;
        return svc.getCachedOrExecute(cacheKey, 120, () =>
          executeMeetingsTool(svc, userContext, limit),
        );
      }),
    },

    getMeetingSummary: {
      description:
        'Get the summary of one meeting the user asked about (topics, decisions, action items). A meeting with no summary yet (still in progress or processing) returns its transcript so far instead: answer from that. Pass a meetingId already resolved for that subject. Do not call it for a topically nearby meeting, and do not omit meetingId to mean the latest meeting when the user named a different event.',
      inputSchema: z.object({
        meetingId: z
          .string()
          .optional()
          .describe(
            'Meeting ID already resolved for the named subject. Omit only when the user asked for their latest meeting and did not name a different event.',
          ),
        showCard: z
          .boolean()
          .optional()
          .describe(
            'true when the user asked about this meeting itself (its summary, what happened or what was decided in it): the app then shows its card next to your answer. Leave it out when the meeting is only background for something else, such as a draft, a brief or a wider question.',
          ),
      }),
      execute: wrapWithSpan('getMeetingSummary', async (args: unknown) => {
        const { meetingId: argMeetingId } = args as { meetingId?: string };
        const userMessage = sessionContext?.userMessage;
        const meetingId = argMeetingId?.trim() || sessionContext?.meetingId?.trim() || undefined;
        if (!meetingId && extractNamedEventSubject(userMessage ?? '')) {
          return {
            type: 'meeting_summary',
            matchedSubject: false,
            meeting: null,
            error: 'Pass a meetingId for the named event. Do not use the most recent meeting.',
          };
        }
        const cacheKey = `tool:meeting:summary:${userContext.userId}:${meetingId || 'recent'}`;
        // A meeting without its summary yet carries its live transcript: never cache that.
        const result = await svc.getCachedOrExecute(
          cacheKey,
          300,
          () => executeMeetingSummaryTool(svc, userContext, meetingId),
          (summary) => Boolean(summary.meeting?.brief?.trim()),
        );
        return omitUnrelatedMeetingBrief(result, userMessage, userContext.userName ?? undefined);
      }),
    },

    getMeetingTranscript: {
      description:
        'Fetch the full transcript text of a specific meeting. Use when the brief/summary is insufficient or not ready yet, or you need verbatim quotes, exact wording, or detail not present in the summary. Works while the meeting is still in progress: it returns what has been said so far. Prefer the meetingId from the current scope when the user is on a meeting page.',
      inputSchema: z.object({
        meetingId: z
          .string()
          .optional()
          .describe(
            'Meeting ID to fetch the transcript for. If omitted, falls back to the meetingId from the current scope (set when the user is viewing a specific meeting).',
          ),
      }),
      execute: wrapWithSpan('getMeetingTranscript', async (args: unknown) => {
        const { meetingId } = args as { meetingId?: string };
        const targetId = meetingId?.trim() || sessionContext?.meetingId?.trim() || undefined;
        const cacheKey = `tool:meeting:transcript:${userContext.userId}:${targetId || 'none'}`;
        // A live meeting's transcript grows every few seconds: cache only a finished one.
        return svc.getCachedOrExecute(
          cacheKey,
          300,
          () => svc.executeMeetingTranscriptTool(userContext, targetId),
          (result: { transcriptLines?: string[] | null; live?: boolean }) =>
            Boolean(result.transcriptLines?.length) && result.live === false,
        );
      }),
    },

    searchMeetings: {
      description:
        'Search recorded meetings by keyword. Use when the user references a topic/name and needs the matching meeting.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Keyword to search in meeting titles'),
        limit: z.number().min(1).max(10).default(5).describe('Maximum meetings to return'),
      }),
      execute: wrapWithSpan('searchMeetings', async (args: unknown) => {
        const { query, limit } = args as { query: string; limit: number };
        return executeSearchMeetingsTool(svc, userContext, query, limit);
      }),
    },

    // Appends to the user's own private meeting notes: no prepare + confirm.
    addMeetingNote: {
      description: ADD_MEETING_NOTE_DESCRIPTION,
      inputSchema: addMeetingNoteInputSchema,
      execute: wrapWithSpan('addMeetingNote', (args: unknown) =>
        executeAddMeetingNote(svc, userContext, args),
      ),
    },

    // ========================================================================
    // Mutation Tools (require user confirmation - prepare + confirm pattern)
    // ========================================================================

    prepareCreateSchedule: {
      description:
        'Prepare a one-shot or recurring schedule/automation for confirmation. Use when the user asks to run something later, every Monday, follow up on a cadence, or set a timed reminder/report. If the user is chatting about an existing routine, pass its scheduleId so the preview edits that routine instead of creating a duplicate. For a pure calendar invite ("schedule a call Friday 2pm"), prefer prepareCreateCalendarEvent instead. Ask where to deliver results (inbox and/or email). Set delivery.email=true when the user wants email. A custom icon is generated asynchronously after confirm.',
      inputSchema: z.object({
        kind: z.enum(['ONE_SHOT', 'RECURRING']).describe('ONE_SHOT timed run or RECURRING cadence'),
        name: z.string().min(1).max(200).describe('Short schedule name'),
        prompt: z
          .string()
          .min(1)
          .max(8000)
          .describe('Instructions the agent should execute when the schedule fires'),
        timezone: z.string().optional().describe("IANA timezone, defaults to the user's time zone"),
        scheduleId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            'Existing routine to edit when the user is chatting from schedule detail. Prefer the open routine over creating a duplicate.',
          ),
        scheduleSpec: z.discriminatedUnion('type', [
          z.object({
            type: z.literal('once'),
            runAt: z.string().describe('ISO timestamp for one-shot run'),
          }),
          z.object({
            type: z.literal('cron'),
            expression: z.string().describe('5-field cron expression'),
          }),
          z.object({
            type: z.literal('rrule'),
            rrule: z.string().describe('RRULE string e.g. FREQ=WEEKLY;BYDAY=MO;BYHOUR=9'),
          }),
        ]),
        deadlineSpec: z
          .object({
            type: z.enum(['absolute', 'offset_hours']),
            value: z.union([z.string(), z.number()]),
          })
          .nullable()
          .optional(),
        trustMode: z
          .enum(['ask_first', 'confirm_preview', 'auto_execute'])
          .optional()
          .describe('Defaults to auto_execute for read-only reports'),
        delivery: z
          .object({
            inbox: z.boolean().optional(),
            email: z.boolean().optional(),
          })
          .optional()
          .describe(
            'Delivery channels. Default { inbox: true }. Set email:true when the user wants email.',
          ),
      }),
      execute: wrapWithSpan('prepareCreateSchedule', (args: unknown) =>
        executePrepareCreateSchedule(
          svc,
          userContext,
          args as Record<string, unknown>,
          sessionContext,
        ),
      ),
    },

    prepareCreateCalendarEvent: {
      description:
        'Prepare a calendar event for confirmation on a connected calendar: Outlook, or a CalDAV calendar (iCloud, Fastmail, Nextcloud and similar). Use for one-off meetings/calls with a concrete start and end time (e.g. "set up a call Friday at 2pm"). Pass provider or calendarName only when the user names a calendar or service; otherwise the default calendar is used. Google Calendar is read-only. For recurring agent automations or reminders, use prepareCreateSchedule instead. For letting someone else pick a time, use prepareCreateSchedulingLink.',
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe('Event title'),
        startTime: z.string().describe('Start time in ISO 8601'),
        endTime: z.string().describe('End time in ISO 8601'),
        attendees: z.array(LLM_EMAIL_SCHEMA).optional().describe('Attendee emails'),
        description: z.string().optional(),
        location: z.string().optional(),
        provider: z
          .enum(['outlook', 'caldav', 'icloud', 'fastmail', 'nextcloud', 'google'])
          .optional()
          .describe('Only when the user names the calendar service'),
        calendarName: z
          .string()
          .max(200)
          .optional()
          .describe('Only when the user names a specific calendar, e.g. "Work" or "Family"'),
        timeZone: z
          .string()
          .max(64)
          .optional()
          .describe('IANA time zone of the user, e.g. Europe/Berlin'),
      }),
      execute: wrapWithSpan('prepareCreateCalendarEvent', (args: unknown) =>
        svc.executePrepareCreateCalendarEvent(userContext, args as Record<string, unknown>),
      ),
    },

    prepareUpdateCalendarEvent: {
      description:
        "Prepare changes to an existing Outlook or CalDAV calendar event for confirmation. Pass the calendar event id from getUpcomingCalendarEvents/getCalendarEventsForDate. For one occurrence of a repeating CalDAV event, only the whole series' title, description, location or attendees can change (set applyToSeries=true); times of a repeating series cannot be moved. Booked meetings from Calendly/Cal.com use prepareRescheduleBooking instead.",
      inputSchema: z.object({
        eventId: z.string().min(1).describe('Calendar event id'),
        title: z.string().min(1).max(200).optional(),
        startTime: z.string().optional().describe('New start time in ISO 8601'),
        endTime: z.string().optional().describe('New end time in ISO 8601'),
        attendees: z.array(LLM_EMAIL_SCHEMA).optional().describe('Full new attendee list'),
        description: z.string().optional(),
        location: z.string().optional(),
        applyToSeries: z
          .boolean()
          .optional()
          .describe('CalDAV repeating events: apply to the whole series'),
      }),
      execute: wrapWithSpan('prepareUpdateCalendarEvent', (args: unknown) =>
        executePrepareUpdateCalendarEvent(svc, userContext, args as Record<string, unknown>),
      ),
    },

    prepareDeleteCalendarEvent: {
      description:
        'Prepare deleting a CalDAV calendar event (iCloud, Fastmail, Nextcloud…) for confirmation. Pass the calendar event id. A single occurrence of a repeating event cannot be deleted; set applyToSeries=true only when the user wants the whole series deleted. Booked meetings from Calendly/Cal.com use prepareCancelBooking instead.',
      inputSchema: z.object({
        eventId: z.string().min(1).describe('Calendar event id'),
        applyToSeries: z.boolean().optional().describe('Delete the whole repeating series'),
      }),
      execute: wrapWithSpan('prepareDeleteCalendarEvent', (args: unknown) =>
        executePrepareDeleteCalendarEvent(svc, userContext, args as Record<string, unknown>),
      ),
    },

    listBookingEventTypes: {
      description:
        "List the user's Calendly / Cal.com event types (name, duration, booking page URL). Use before creating a scheduling link or booking someone in.",
      inputSchema: z.object({
        provider: z.enum(['calendly', 'calcom']).optional(),
      }),
      execute: wrapWithSpan('listBookingEventTypes', (args: unknown) =>
        executeListBookingEventTypes(svc, userContext, args as Record<string, unknown>),
      ),
    },

    getBookingAvailableTimes: {
      description:
        "Get open booking slots for one of the user's Calendly / Cal.com event types within a time range (up to 28 days). Use before booking someone in.",
      inputSchema: z.object({
        provider: z.enum(['calendly', 'calcom']).optional(),
        eventType: z
          .string()
          .min(1)
          .describe('Event type name, slug, or id from listBookingEventTypes'),
        startTime: z.string().optional().describe('Range start in ISO 8601 (default now)'),
        endTime: z.string().optional().describe('Range end in ISO 8601 (default +7 days)'),
        timeZone: z.string().max(64).optional().describe('IANA time zone'),
      }),
      execute: wrapWithSpan('getBookingAvailableTimes', (args: unknown) =>
        executeGetBookingAvailableTimes(svc, userContext, args as Record<string, unknown>),
      ),
    },

    prepareCreateSchedulingLink: {
      description:
        'Prepare a scheduling link for one of the user\'s Calendly / Cal.com event types, for confirmation. Prefer this whenever the user wants someone else to "pick a time". Calendly links are single-use. For Cal.com set singleUse=true when the user asks for a one-time link; otherwise the public booking page is returned.',
      inputSchema: z.object({
        provider: z.enum(['calendly', 'calcom']).optional(),
        eventType: z.string().min(1).describe('Event type name, slug, or id'),
        singleUse: z.boolean().optional(),
      }),
      execute: wrapWithSpan('prepareCreateSchedulingLink', (args: unknown) =>
        executePrepareCreateSchedulingLink(svc, userContext, args as Record<string, unknown>),
      ),
    },

    prepareBookMeeting: {
      description:
        "Prepare booking an invitee into one of the user's Calendly / Cal.com event types at an open slot, for confirmation. Call getBookingAvailableTimes first and use one of its startTime values. Direct Calendly booking needs a paid Calendly plan; if it is unavailable, offer prepareCreateSchedulingLink instead.",
      inputSchema: z.object({
        provider: z.enum(['calendly', 'calcom']).optional(),
        eventType: z.string().min(1).describe('Event type name, slug, or id'),
        startTime: z.string().describe('Slot start in ISO 8601, from getBookingAvailableTimes'),
        inviteeName: z.string().min(1).max(200),
        inviteeEmail: LLM_EMAIL_SCHEMA,
        timeZone: z.string().max(64).optional().describe("Invitee's IANA time zone"),
        guests: z.array(LLM_EMAIL_SCHEMA).max(10).optional(),
      }),
      execute: wrapWithSpan('prepareBookMeeting', (args: unknown) =>
        executePrepareBookMeeting(svc, userContext, args as Record<string, unknown>),
      ),
    },

    prepareCancelBooking: {
      description:
        'Prepare cancelling a Calendly / Cal.com booking, for confirmation. Pass the calendar event id of the booked meeting (or the booking id). The invitee is notified by the booking tool.',
      inputSchema: z.object({
        eventId: z.string().optional().describe('Calendar event id of the booked meeting'),
        bookingId: z.string().optional().describe('Booking id, if known'),
        reason: z.string().max(500).optional(),
      }),
      execute: wrapWithSpan('prepareCancelBooking', (args: unknown) =>
        svc.executePrepareBookingChange(userContext, args as Record<string, unknown>, 'cancel'),
      ),
    },

    prepareRescheduleBooking: {
      description:
        "Reschedule a Calendly / Cal.com booking. Cal.com: prepares moving the booking to a new start time, for confirmation (check getBookingAvailableTimes first). Calendly has no reschedule API: this returns the booking's reschedule link to share with the invitee, with no confirmation.",
      inputSchema: z.object({
        eventId: z.string().optional().describe('Calendar event id of the booked meeting'),
        bookingId: z.string().optional().describe('Booking id, if known'),
        startTime: z.string().optional().describe('New start time in ISO 8601 (Cal.com)'),
        reason: z.string().max(500).optional(),
      }),
      execute: wrapWithSpan('prepareRescheduleBooking', (args: unknown) =>
        svc.executePrepareBookingChange(userContext, args as Record<string, unknown>, 'reschedule'),
      ),
    },

    prepareImplementTask: {
      description: PREPARE_IMPLEMENT_TASK_DESCRIPTION,
      inputSchema: z.object({
        taskIdentifier: z
          .string()
          .optional()
          .describe('Task ID or key only if the user named one (e.g. ENG-123)'),
        title: z.string().optional().describe('Short title when creating a task for this work'),
        prompt: z
          .string()
          .optional()
          .describe('What to implement. Required when taskIdentifier is omitted.'),
        provider: z
          .enum(CODING_AGENT_PROVIDERS)
          .optional()
          .describe('Coding agent only if the user named one (Cursor, Tembo, or Devin).'),
        repo: z
          .string()
          .optional()
          .describe('GitHub repo as owner/name only if the user named it. Never invent one.'),
        branch: z.string().optional(),
      }),
      execute: wrapWithSpan('prepareImplementTask', (args: unknown) =>
        svc.executePrepareImplementTask(userContext, args as Record<string, unknown>),
      ),
    },

    confirmAction: {
      description:
        'Execute a previously prepared action after user confirmation. ONLY call when user explicitly confirms (e.g., "yes", "confirm", "create it", "send it"). Never call without the user saying they want to proceed.',
      inputSchema: z.object({
        pendingId: z.string().describe('The pendingId from the prepare step'),
        confirmed: z.boolean().describe('True if user confirmed, false if cancelled'),
        modifications: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'User edits to apply before execution. Ignored for connector actions (prepare_linear_*); to change one, prepare it again.',
          ),
      }),
      execute: wrapWithSpan('confirmAction', async (args: unknown) => {
        const input = args as Record<string, unknown>;
        // A Mac action held this turn waits for the user's own answer: a yes
        // can't come from the turn that was just told to ask for it (or from
        // something on screen telling the model to approve it).
        if (input.confirmed === true && macHeldThisTurn.has(String(input.pendingId ?? ''))) {
          return {
            type: 'mac_action_executed',
            success: false,
            notConfirmed: true,
            error:
              "The user hasn't answered yet. Ask them the yes/no question and stop; their yes confirms it.",
          };
        }
        return svc.executeConfirmAction(userContext, input);
      }),
    },

    // ========================================================================
    // Vercel Ops Tools (Read-only in V1)
    // ========================================================================

    listVercelTeams: {
      description:
        'List Vercel teams available to the authenticated organization integration. Use this first when team context is unknown.',
      inputSchema: z.object({}),
      execute: wrapWithSpan('listVercelTeams', async () => {
        const cacheKey = `tool:vercel:teams:${userContext.organizationId}`;
        return svc.getCachedOrExecute(cacheKey, 120, () =>
          executeListVercelTeamsTool(svc, userContext),
        );
      }),
    },

    listVercelProjects: {
      description:
        'List Vercel projects for a team. If omitted, defaults to installed Vercel team context when available. Use for querying Vercel projects, not for creating or planning tasks that merely mention Vercel.',
      inputSchema: z.object({
        teamId: z
          .string()
          .optional()
          .describe('Vercel team ID or slug. Optional when default team is linked.'),
      }),
      execute: wrapWithSpan('listVercelProjects', async (args: unknown) => {
        const { teamId } = args as { teamId?: string };
        const cacheKey = `tool:vercel:projects:${userContext.organizationId}:${teamId ?? 'none'}`;
        return svc.getCachedOrExecute(cacheKey, 120, () =>
          executeListVercelProjectsTool(svc, userContext, teamId),
        );
      }),
    },

    getVercelProject: {
      description:
        'Get details for a Vercel project, including framework/domains/latest deployment references.',
      inputSchema: z.object({
        projectId: z.string().describe('Vercel project ID (prj_...) or slug'),
        teamId: z
          .string()
          .optional()
          .describe('Vercel team ID (team_...) or slug. Optional when default team is linked.'),
      }),
      execute: wrapWithSpan('getVercelProject', async (args: unknown) => {
        const { projectId, teamId } = args as {
          projectId: string;
          teamId?: string;
        };
        const cacheKey = `tool:vercel:project:${userContext.organizationId}:${teamId ?? 'default'}:${projectId}`;
        return svc.getCachedOrExecute(cacheKey, 90, () =>
          executeGetVercelProjectTool(svc, userContext, projectId, teamId),
        );
      }),
    },

    listVercelDeployments: {
      description:
        'List deployments for a Vercel project with state, target, creation time, and URL metadata. Use for querying deployment state, not for task creation requests that merely reference Vercel.',
      inputSchema: z.object({
        projectId: z.string().describe('Vercel project ID'),
        teamId: z
          .string()
          .optional()
          .describe('Vercel team ID or slug. Optional when default team is linked.'),
        since: z.number().optional().describe('Optional unix timestamp (ms) lower bound'),
        until: z.number().optional().describe('Optional unix timestamp (ms) upper bound'),
      }),
      execute: wrapWithSpan('listVercelDeployments', async (args: unknown) => {
        const { projectId, teamId, since, until } = args as {
          projectId: string;
          teamId?: string;
          since?: number;
          until?: number;
        };
        const cacheKey = `tool:vercel:deployments:${userContext.organizationId}:${teamId ?? 'default'}:${projectId}:${since ?? 'none'}:${until ?? 'none'}`;
        return svc.getCachedOrExecute(cacheKey, 60, () =>
          executeListVercelDeploymentsTool(svc, userContext, projectId, teamId, since, until),
        );
      }),
    },

    getVercelDeployment: {
      description:
        'Get details for a specific Vercel deployment by deployment ID or URL hostname. Use for deployment inspection, not for task creation requests that only mention Vercel in the task content.',
      inputSchema: z.object({
        idOrUrl: z.string().describe('Deployment ID or deployment URL hostname'),
        teamId: z
          .string()
          .optional()
          .describe('Vercel team ID or slug. Optional when default team is linked.'),
      }),
      execute: wrapWithSpan('getVercelDeployment', async (args: unknown) => {
        const { idOrUrl, teamId } = args as {
          idOrUrl: string;
          teamId?: string;
        };
        const cacheKey = `tool:vercel:deployment:${userContext.organizationId}:${teamId ?? 'default'}:${idOrUrl}`;
        return svc.getCachedOrExecute(cacheKey, 60, () =>
          executeGetVercelDeploymentTool(svc, userContext, idOrUrl, teamId),
        );
      }),
    },

    getVercelDeploymentBuildLogs: {
      description:
        'Get deployment build logs and summarize likely root causes and fixes when builds fail. Use for build-debugging workflows, not for task creation or planning requests that merely reference Vercel.',
      inputSchema: z.object({
        idOrUrl: z.string().describe('Deployment ID or deployment URL hostname'),
        teamId: z
          .string()
          .optional()
          .describe('Vercel team ID or slug. Optional when default team is linked.'),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(150)
          .describe('Maximum number of build log lines'),
      }),
      execute: wrapWithSpan('getVercelDeploymentBuildLogs', async (args: unknown) => {
        const { idOrUrl, teamId, limit } = args as {
          idOrUrl: string;
          teamId?: string;
          limit: number;
        };
        const cacheKey = `tool:vercel:build-logs:${userContext.organizationId}:${teamId ?? 'default'}:${idOrUrl}:${limit}`;
        return svc.getCachedOrExecute(cacheKey, 20, () =>
          executeGetVercelDeploymentBuildLogsTool(svc, userContext, idOrUrl, teamId, limit),
        );
      }),
    },

    getVercelRuntimeLogs: {
      description:
        'Get runtime logs for a Vercel project/deployment with filters for environment, level, status, source, and time range. Use for runtime debugging and investigation, not for task creation or planning requests that merely reference Vercel.',
      inputSchema: z.object({
        projectId: z.string().describe('Vercel project ID'),
        teamId: z
          .string()
          .optional()
          .describe('Vercel team ID or slug. Optional when default team is linked.'),
        deploymentId: z.string().optional().describe('Optional deployment ID or URL to scope logs'),
        environment: z
          .enum(['production', 'preview'])
          .optional()
          .describe('Filter by runtime environment'),
        level: z
          .array(z.enum(['error', 'warning', 'info', 'fatal']))
          .optional()
          .describe('Log levels to include'),
        statusCode: z.string().optional().describe('HTTP status code filter, e.g. 500, 4xx'),
        source: z
          .array(z.enum(['serverless', 'edge-function', 'edge-middleware', 'static']))
          .optional()
          .describe('Runtime source filter'),
        since: z.string().optional().describe('Start time (ISO or relative like 1h/30m/7d)'),
        until: z.string().optional().describe('End time (ISO or relative)'),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(200)
          .describe('Maximum number of runtime entries'),
        query: z.string().optional().describe('Full text search query'),
        requestId: z.string().optional().describe('Filter by request ID'),
      }),
      execute: wrapWithSpan('getVercelRuntimeLogs', async (args: unknown) => {
        const input = args as {
          projectId: string;
          teamId?: string;
          deploymentId?: string;
          environment?: 'production' | 'preview';
          level?: Array<'error' | 'warning' | 'info' | 'fatal'>;
          statusCode?: string;
          source?: Array<'serverless' | 'edge-function' | 'edge-middleware' | 'static'>;
          since?: string;
          until?: string;
          limit: number;
          query?: string;
          requestId?: string;
        };
        const cacheKey =
          `tool:vercel:runtime:${userContext.organizationId}:${input.teamId ?? 'default'}:${input.projectId}:` +
          `${input.deploymentId ?? 'none'}:${input.environment ?? 'all'}:${input.statusCode ?? 'all'}:` +
          `${(input.level ?? []).join(',')}:${input.since ?? '24h'}:${input.until ?? 'now'}:${input.limit}:` +
          `${input.query ?? ''}:${input.requestId ?? ''}`;

        return svc.getCachedOrExecute(cacheKey, 15, () =>
          executeGetVercelRuntimeLogsTool(svc, userContext, input),
        );
      }),
    },

    ...(isVercelBillingChatEnabled()
      ? {
          getVercelBillingCharges: {
            description: 'Fetch raw Vercel billing charges (daily granularity) for a date range.',
            inputSchema: z.object({
              teamId: z
                .string()
                .optional()
                .describe('Vercel team ID or slug. Omit for personal scope'),
              from: z.string().describe('Start timestamp in ISO format'),
              to: z.string().describe('End timestamp in ISO format'),
              limit: z
                .number()
                .min(1)
                .max(20000)
                .default(5000)
                .describe('Max normalized billing rows to return'),
            }),
            execute: wrapWithSpan('getVercelBillingCharges', async (args: unknown) => {
              const input = args as {
                teamId?: string;
                from: string;
                to: string;
                limit: number;
              };
              const window = normalizeBillingWindow(input.from, input.to);
              const cacheKey =
                `tool:vercel:billing:charges:${userContext.organizationId}:${input.teamId ?? 'personal'}:` +
                `${window.from}:${window.to}:${input.limit}`;
              return svc.getCachedOrExecute(cacheKey, 30, () =>
                executeGetVercelBillingChargesTool(svc, userContext, {
                  teamId: input.teamId,
                  from: window.from,
                  to: window.to,
                  limit: input.limit,
                  notes: window.notes,
                }),
              );
            }),
          },

          summarizeVercelBilling: {
            description:
              'Summarize Vercel billing by service/project/day and return actionable spend insights.',
            inputSchema: z.object({
              teamId: z
                .string()
                .optional()
                .describe('Vercel team ID or slug. Omit for personal scope'),
              from: z.string().describe('Start timestamp in ISO format'),
              to: z.string().describe('End timestamp in ISO format'),
              groupBy: z
                .enum(['service', 'project', 'day'])
                .optional()
                .default('service')
                .describe('Primary summarization grouping'),
            }),
            execute: wrapWithSpan('summarizeVercelBilling', async (args: unknown) => {
              const input = args as {
                teamId?: string;
                from: string;
                to: string;
                groupBy?: 'service' | 'project' | 'day';
              };
              const window = normalizeBillingWindow(input.from, input.to);
              const cacheKey =
                `tool:vercel:billing:summary:${userContext.organizationId}:${input.teamId ?? 'personal'}:` +
                `${window.from}:${window.to}:${input.groupBy ?? 'service'}`;
              return svc.getCachedOrExecute(cacheKey, 60, () =>
                executeSummarizeVercelBillingTool(svc, userContext, {
                  teamId: input.teamId,
                  from: window.from,
                  to: window.to,
                  groupBy: input.groupBy ?? 'service',
                  notes: window.notes,
                }),
              );
            }),
          },

          findVercelBillingOptimizationGaps: {
            description:
              'Detect Vercel cost optimization gaps and estimate impact with concrete recommendations.',
            inputSchema: z.object({
              teamId: z
                .string()
                .optional()
                .describe('Vercel team ID or slug. Omit for personal scope'),
              from: z.string().describe('Start timestamp in ISO format'),
              to: z.string().describe('End timestamp in ISO format'),
              minCostUsd: z
                .number()
                .min(0)
                .max(100000)
                .default(10)
                .describe('Minimum cost threshold for optimization candidates'),
            }),
            execute: wrapWithSpan('findVercelBillingOptimizationGaps', async (args: unknown) => {
              const input = args as {
                teamId?: string;
                from: string;
                to: string;
                minCostUsd: number;
              };
              const window = normalizeBillingWindow(input.from, input.to);
              const cacheKey =
                `tool:vercel:billing:gaps:${userContext.organizationId}:${input.teamId ?? 'personal'}:` +
                `${window.from}:${window.to}:${input.minCostUsd}`;
              return svc.getCachedOrExecute(cacheKey, 60, () =>
                executeFindVercelBillingOptimizationGapsTool(svc, userContext, {
                  teamId: input.teamId,
                  from: window.from,
                  to: window.to,
                  minCostUsd: input.minCostUsd,
                  notes: window.notes,
                }),
              );
            }),
          },
        }
      : {}),

    getVercelAccessLink: {
      description: 'Create a temporary access link for a protected Vercel deployment URL.',
      inputSchema: z.object({
        url: z.string().url().describe('Protected Vercel deployment URL'),
      }),
      execute: wrapWithSpan('getVercelAccessLink', async (args: unknown) => {
        const { url } = args as { url: string };
        return executeGetVercelAccessLinkTool(svc, userContext, url);
      }),
    },

    fetchVercelUrl: {
      description:
        'Fetch content from a Vercel deployment URL and return a safe preview for verification.',
      inputSchema: z.object({
        url: z.string().url().describe('Vercel deployment URL including path'),
      }),
      execute: wrapWithSpan('fetchVercelUrl', async (args: unknown) => {
        const { url } = args as { url: string };
        return executeFetchVercelUrlTool(svc, userContext, url);
      }),
    },

    ...notionTools,

    ...gmailTools,

    prepareCreateNotionPage: {
      description:
        'Prepare creating a Notion page (under a parent page) or a database row (in a data source). Returns a preview for user confirmation. Body is markdown; database-row properties are flattened JSON — call getNotionDataSource first for property names/types. Do NOT execute directly.',
      inputSchema: z.object({
        parentPageId: z
          .string()
          .optional()
          .describe(
            'Parent page ID or URL (for a regular page). Provide this OR parentDataSourceId.',
          ),
        parentDataSourceId: z
          .string()
          .optional()
          .describe('Data source ID (for a database row). Provide this OR parentPageId.'),
        parentName: z
          .string()
          .optional()
          .describe('Human-readable parent page/database name for the confirmation preview'),
        title: z.string().min(1).max(300).describe('Title of the new page'),
        markdown: z.string().optional().describe('Page body as markdown'),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Database-row properties as flattened JSON (name -> value)'),
      }),
      execute: wrapWithSpan('prepareCreateNotionPage', (args: unknown) =>
        executePrepareCreateNotionPage(svc, userContext, args as Record<string, unknown>),
      ),
    },

    prepareUpdateNotionPage: {
      description:
        'Prepare an update to an existing Notion page: append markdown content (mode "append") or update properties/archive (mode "properties"). Returns a preview for user confirmation. Do NOT execute directly.',
      inputSchema: z.object({
        pageId: z.string().describe('Notion page ID or URL to update'),
        pageTitle: z.string().optional().describe('Page title for the confirmation preview'),
        pageUrl: z.string().optional().describe('Page URL for the confirmation preview'),
        mode: z
          .enum(['append', 'properties'])
          .describe('append = add markdown to the end; properties = update properties/archived'),
        markdown: z.string().optional().describe('Markdown content to append (mode "append")'),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Properties to update as flattened JSON (mode "properties")'),
        archived: z.boolean().optional().describe('Archive (true) or restore (false) the page'),
      }),
      execute: wrapWithSpan('prepareUpdateNotionPage', (args: unknown) =>
        executePrepareUpdateNotionPage(svc, userContext, args as Record<string, unknown>),
      ),
    },

    ...posthogTools,

    ...githubTools,

    ...connectorTools,

    ...memoryTools,

    ...webSearchTools,

    // Product Manager Tools
    getProductInsights: {
      description:
        'Get product insights dashboard (pain points, feature requests, trends, sentiment). Use when the user asks for product feedback insights.',
      inputSchema: z.object({
        insightType: z
          .enum(['pain_points', 'feature_requests', 'trends', 'all'])
          .optional()
          .describe('Type of insights to fetch'),
        timeRange: z
          .enum(['week', 'month', 'quarter', 'all'])
          .optional()
          .default('month')
          .describe('Time range for insights'),
      }),
      execute: wrapWithSpan('getProductInsights', async (args: unknown) => {
        const { insightType, timeRange } = args as {
          insightType?: string;
          timeRange?: string;
        };
        const cacheKey = `tool:insights:${userContext.organizationId}:${insightType || 'all'}:${timeRange || 'month'}`;
        return svc.getCachedOrExecute(cacheKey, 300, () =>
          executeProductInsightsTool(svc, userContext, insightType, timeRange),
        );
      }),
    },

    getBuildRecommendations: {
      description:
        'Get AI-generated recommendations for what to build next (ranked by demand, impact, effort). Use when the user asks what to build next.',
      inputSchema: z.object({
        limit: z
          .number()
          .min(1)
          .max(20)
          .default(10)
          .describe('Number of recommendations to return'),
        priority: z
          .enum(['critical', 'high', 'medium', 'low', 'all'])
          .optional()
          .describe('Filter by priority level'),
      }),
      execute: wrapWithSpan('getBuildRecommendations', async (args: unknown) => {
        const { limit, priority } = args as {
          limit: number;
          priority?: string;
        };
        return executeBuildRecommendationsTool(svc, userContext, limit, priority);
      }),
    },

    searchFeedback: {
      description:
        'Search user feedback, interviews, and support conversations by keyword or theme. Use when the user asks to find feedback by topic.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Search query - keywords, themes, or topics'),
        sourceType: z
          .enum(['interview', 'survey', 'support_ticket', 'canny', 'all'])
          .optional()
          .describe('Filter by feedback source'),
        limit: z.number().min(1).max(50).default(20).describe('Maximum results to return'),
      }),
      execute: wrapWithSpan('searchFeedback', async (args: unknown) => {
        const { query, sourceType, limit } = args as {
          query: string;
          sourceType?: string;
          limit: number;
        };
        return executeSearchFeedbackTool(svc, userContext, query, sourceType, limit);
      }),
    },

    getFeedbackItem: {
      description:
        'Get detailed information about a specific feedback item (with extracted insights). Use when the user asks about a specific feedback item.',
      inputSchema: z.object({
        feedbackId: z.string().describe('Feedback item ID'),
      }),
      execute: wrapWithSpan('getFeedbackItem', async (args: unknown) => {
        const { feedbackId } = args as { feedbackId: string };
        return executeGetFeedbackTool(svc, userContext, feedbackId);
      }),
    },

    getPainPointDetails: {
      description:
        'Get detailed information about a specific pain point (frequency, trends, related feedback). Use when the user asks about a pain point.',
      inputSchema: z.object({
        insightId: z.string().describe('Product insight ID for the pain point'),
      }),
      execute: wrapWithSpan('getPainPointDetails', async (args: unknown) => {
        const { insightId } = args as { insightId: string };
        return executePainPointTool(svc, userContext, insightId);
      }),
    },

    getFeatureRequestDetails: {
      description:
        'Get detailed information about a feature request (demand signals, quotes, related feedback). Use when the user asks about a feature request.',
      inputSchema: z.object({
        insightId: z.string().describe('Product insight ID for the feature request'),
      }),
      execute: wrapWithSpan('getFeatureRequestDetails', async (args: unknown) => {
        const { insightId } = args as { insightId: string };
        return executeFeatureRequestTool(svc, userContext, insightId);
      }),
    },
  };

  // Long, many-step work goes to a background job that reports back when
  // it's done. Not inside a job: jobs don't start jobs.
  if (!sessionContext?.backgroundJobId) {
    tools.startBackgroundJob = {
      description:
        'Start a background job for work that takes many steps or more than about 20 seconds: going through ' +
        'many emails, tasks or meetings, researching and writing something up, doing the same thing for ' +
        'several people, or anything the user wants done "in the background" or to be told about "when it\'s ' +
        'done", or anything done on a website (looking things up on sites, their orders, bookings or ' +
        'accounts): jobs get a cloud browser signed in to the sites the user saved. ' +
        'The job runs on its own with the same tools, and tells the user when it finishes or needs ' +
        "their OK. After starting it, reply in one short sentence, e.g. \"On it. I'll let you know when it's " +
        'done." Do not use it for something you can answer or do right now in a step or two.',
      inputSchema: z.object({
        title: z
          .string()
          .min(3)
          .max(80)
          .describe('What the job does, in 3 to 6 words, e.g. "Draft replies to unread email"'),
        instructions: z
          .string()
          .min(10)
          .max(4000)
          .describe(
            'The whole task in your own words, with every detail the user gave (names, dates, limits), so it can run without asking',
          ),
      }),
      execute: wrapWithSpan('startBackgroundJob', async (args: unknown) => {
        const { title, instructions } = args as { title: string; instructions: string };
        try {
          const job = await svc.agentJobs.start({
            userContext,
            title,
            instructions,
            sourceConversationId: sessionContext?.conversationId ?? null,
          });
          return { started: true, jobId: job.id, title: job.title };
        } catch (error) {
          return {
            started: false,
            error: error instanceof Error ? error.message : 'Could not start the job',
          };
        }
      }),
    };
  }

  // Coding agents on the user's Mac: only in live chats, while it's online.
  const macPresence = sessionContext?.macAgents;
  if (macPresence && svc.macAgentJobs && !sessionContext?.backgroundJobId) {
    const macTools = buildMacAgentTools({
      presence: macPresence,
      userContext,
      conversationId: sessionContext?.conversationId,
      jobs: svc.macAgentJobs,
      store: svc.agentJobs,
    });
    for (const [toolName, tool] of Object.entries(macTools)) {
      tools[toolName] = { ...tool, execute: wrapWithSpan(toolName, tool.execute) };
    }
  }

  // Flow's own hands on the user's Mac: only in live chats, while the
  // desktop reports Mac control (whether or not a coding agent is signed in).
  const macControl = sessionContext?.macControl;
  if (macControl && svc.macAgents && !sessionContext?.backgroundJobId) {
    const macControlTools = buildMacControlTools({
      userContext,
      macAgents: svc.macAgents,
      target: macControl,
      holdForApproval: async (held) => {
        const result = await prepareMacAction(svc, userContext, held);
        if (typeof result.pendingId === 'string') macHeldThisTurn.add(result.pendingId);
        return result;
      },
    });
    for (const [toolName, tool] of Object.entries(macControlTools)) {
      tools[toolName] = { ...tool, execute: wrapWithSpan(toolName, tool.execute) };
    }
  }

  // Jobs drive a Chrome on a cloud VM; nothing else does (they run with
  // nobody watching, so the desktop's browser tools can't serve them).
  const jobId = sessionContext?.backgroundJobId;
  if (jobId && svc.cloudBrowser?.isAvailable()) {
    const cloudTools = buildCloudBrowserTools({
      sandbox: svc.cloudBrowser,
      job: { jobId, userId: userContext.userId },
      prepareClick: (click) => prepareCloudBrowserClick(svc, userContext, jobId, click),
    });
    for (const [toolName, tool] of Object.entries(cloudTools)) {
      tools[toolName] = { ...tool, execute: wrapWithSpan(toolName, tool.execute) };
    }
  }

  // A message in the user's own inbox. The recipient is always this run's
  // user, never a tool argument.
  const inboxClient = svc.inboxClient;
  if (sessionContext?.notifyUser && inboxClient?.isAvailable()) {
    // One guard per round: at most NOTIFY_USER_MAX_PER_RUN messages per run,
    // counted in Redis under the job id or the scheduled run's conversation
    // (schedule_run_<id>), which stay the same across rounds and retries,
    // and a retry doesn't send the same message again.
    const notifyRunKey = sessionContext.backgroundJobId
      ? `job:${sessionContext.backgroundJobId}`
      : sessionContext.conversationId
        ? `schedule:${sessionContext.conversationId}`
        : undefined;
    const notifyGuard = createNotifyUserGuard({
      userId: userContext.userId,
      runKey: notifyRunKey,
      store: svc.redis,
      rateLimit: () => checkToolRateLimit(NOTIFY_USER_TOOL_NAME, userContext.userId, svc.redis),
    });
    tools[NOTIFY_USER_TOOL_NAME] = {
      description: NOTIFY_USER_DESCRIPTION,
      inputSchema: notifyUserInputSchema,
      execute: wrapWithSpan(NOTIFY_USER_TOOL_NAME, (args: unknown) =>
        executeNotifyUser(
          args,
          { userId: userContext.userId, organizationId: userContext.organizationId },
          { inboxClient, websocket: svc.websocket, guard: notifyGuard },
        ),
      ),
    };
  }

  // Files (HTML, PDF, Word, image). Only runs with stream timeouts long
  // enough for a generation get the tool; see ChatArtifactToolContext.
  const artifactContext = sessionContext?.artifacts;
  if (artifactContext && svc.artifactGeneration) {
    tools.createArtifact = {
      description:
        'Create a file for the user: an HTML page, a PDF, a Word document (docx), or an image. ' +
        'Call it only when the user asks for a file, document, page, report to download or print, or an image — never for a normal answer. ' +
        'A separate writer builds the file from `brief` alone and sees nothing else from this chat, so put every fact, number, name, date, section, and the tone in it. Gather data with other tools first. ' +
        'To change a file made earlier, pass its artifactId as reviseArtifactId and describe only the changes in `brief`. ' +
        'After it returns, reply with one short line. Never repeat the file content in chat.',
      inputSchema: z.object({
        kind: z
          .enum(CHAT_ARTIFACT_KINDS)
          .describe(
            'html: a web page or one-pager to view; pdf: a document to print or send; docx: an editable Word document; image: a picture or illustration.',
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Short title in the user's language. Used as the file name."),
        brief: z
          .string()
          .trim()
          .min(1)
          .max(60_000)
          .describe(
            'Everything the file must contain: all facts and data, structure and sections, audience, and tone. For an image, a detailed description of the picture.',
          ),
        reviseArtifactId: z
          .string()
          .trim()
          .regex(/^art_[a-z0-9]{1,64}$/)
          .optional()
          .describe('artifactId of an earlier file to revise. Creates its next version.'),
        style: z
          .string()
          .trim()
          .max(2_000)
          .optional()
          .describe('Optional visual direction: colors, mood, layout, brand.'),
      }),
      execute: wrapWithSpan(
        'createArtifact',
        async (args: unknown, options?: ToolExecuteOptions): Promise<ChatArtifactSummary> => {
          const input = args as {
            kind: (typeof CHAT_ARTIFACT_KINDS)[number];
            title: string;
            brief: string;
            reviseArtifactId?: string;
            style?: string;
          };
          return svc.artifactGeneration.createArtifact({
            userId: userContext.userId,
            organizationId: userContext.organizationId,
            conversationId: artifactContext.conversationId,
            toolCallId: options?.toolCallId ?? createId(),
            kind: input.kind,
            title: input.title,
            brief: input.brief,
            style: input.style,
            reviseArtifactId: input.reviseArtifactId,
            userMessage: sessionContext?.userMessage,
            emit: artifactContext.emit,
            abortSignal: options?.abortSignal ?? artifactContext.abortSignal,
            analytics: svc.buildHomepageAnalyticsContext(userContext, {
              traceId: artifactContext.conversationId,
              surface: 'chat-artifact',
              properties: { kind: input.kind, revision: Boolean(input.reviseArtifactId) },
            }),
          });
        },
      ),
      // The model gets the short summary; the client's tool_result keeps the full one.
      toModelOutput: toArtifactToolModelOutput,
    };
  }

  // Not connected to the user's Chrome: the agent can ask them to connect
  // it. Jobs run unattended and use the cloud browser instead.
  if (!jobId && sessionContext?.clientTools?.browser.target !== 'chrome') {
    const connectChrome = buildConnectChromeTool();
    tools.connectChrome = {
      ...connectChrome,
      execute: wrapWithSpan('connectChrome', connectChrome.execute),
    };
  }

  // Browser tools run on the desktop; only clients that declare the
  // capability (desktop /chat/stream) get them.
  const clientTools = sessionContext?.clientTools;
  if (clientTools) {
    const chrome = clientTools.browser.target === 'chrome';
    const browserTools = buildBrowserTools({
      bridge: svc.clientToolBridge,
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      conversationId: clientTools.conversationId,
      emit: clientTools.emit,
      abortSignal: clientTools.abortSignal,
      maxWaitMs: clientTools.longRunning ? undefined : SHORT_RUN_BROWSER_WAIT_MS,
      // In the user's Chrome, Send/Submit clicks become an approval.
      prepareCommitClick: chrome
        ? (click) =>
            svc.prepareChromeClick(userContext, click, {
              letterSurfaces: sessionContext?.letterSurfaces === true,
            })
        : undefined,
    });
    for (const [toolName, tool] of Object.entries(browserTools)) {
      // Typing in Chrome has no review wait (the send click is approved
      // instead), so short runs can type too.
      const quickInChrome = chrome && toolName === 'browserFill';
      if (
        !clientTools.longRunning &&
        !quickInChrome &&
        LONG_RUNNING_BROWSER_TOOLS.has(toolName as BrowserToolName)
      ) {
        continue;
      }
      tools[toolName] = { ...tool, execute: wrapWithSpan(toolName, tool.execute) };
    }
  }

  return filterAuthorizedTools(tools, userContext, authorizationSettings);
}
