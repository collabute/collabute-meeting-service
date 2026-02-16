import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { VercelAiService, LangfuseService, type ToolDefinition } from '../ai';
import { CalendarSyncService } from '../calendar';
import { GmailService } from '../gmail';
import { MeetingsService } from '../meetings';
import { RedisService } from '../redis';
import {
  CommunicationServiceClient,
  GatewayMemoryClient,
  TaskServiceClient,
} from '../common';
import { DEFAULT_CHAT_MODEL, FAST_CLASSIFY_MODEL } from '../common/constants';
import {
  ContextGraphPublisherService,
  type ToolCallData,
  type ContextSourceRef,
} from '../context-graph';
import {
  CHAT_SYSTEM_PROMPT,
  type ChatMessageInput,
  type ChatStreamEvent,
  type UserContext,
  type MessagePart,
  type ChatIntent,
  TOOL_GROUPS,
} from './chat.types';
import {
  buildFallbackResponse,
  buildToolSummary,
  isGenericResponse,
} from './response-guard';
import { buildToolPickerPrompt, parseToolPickerResponse } from './tool-router';
import { shouldUseCasualRouting } from './casual-guard';
import { normalizeGmailSearchQuery } from './gmail-query-builder';
import {
  type PendingTaskAction,
  type PendingAction,
  type PendingCreateTask,
  type PendingBulkCreateTasks,
  type PendingCreateCalendarEvent,
  type PendingUpdateCalendarEvent,
  type PendingCreateEmail,
  PENDING_ACTION_TTL_SECONDS,
  PENDING_ACTION_KEY_PREFIX,
} from './pending-action.types';
import { createId } from '@paralleldrive/cuid2';

interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly langfuse: LangfuseService,
    private readonly calendarService: CalendarSyncService,
    private readonly gmailService: GmailService,
    private readonly meetingsService: MeetingsService,
    private readonly redis: RedisService,
    private readonly communicationService: CommunicationServiceClient,
    private readonly contextGraph: ContextGraphPublisherService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly taskService: TaskServiceClient,
  ) {}

  /**
   * Stream chat response with AI-driven tool calling
   * Flow matches the diagram:
   * 1. User Message → Extract Text
   * 2. Casual Check (Fast LLM) → If casual: Fast Response
   * 3. If not casual: Classify Intent → Filter Tools by Intent
   * 4. Check Cache → Execute with maxSteps → Cache Results → Stream Response
   */
  async *streamChat(
    input: ChatMessageInput,
    userContext: UserContext,
  ): AsyncGenerator<ChatStreamEvent> {
    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    // Step 1: Extract text content from input
    const textContent = this.extractTextFromInput(input);
    if (!textContent) {
      yield { type: 'error', error: 'Message content is required' };
      return;
    }

    const conversationId =
      input.conversationId ||
      `conv_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    // Get conversation history (used for routing decisions and context)
    const history = await this.getConversationHistory(conversationId);

    // Step 2: Casual Check + Intent Classification (Fast LLM - GPT OSS 120B)
    // Single call that returns: { isCasual, intent, maxSteps }
    const { isCasual, intent, maxSteps } =
      await this.classifyMessage(textContent);

    // Step 2a: Fast Path - Casual Response (skip tool calls)
    if (shouldUseCasualRouting(isCasual, history.length)) {
      this.logger.debug(
        `[Chat] Fast path: casual message detected: "${textContent.substring(0, 30)}"`,
      );
      yield* this.streamCasualResponse(input, userContext);
      return;
    }

    // Step 3: Not casual - proceed with tool-based response

    // Create Langfuse trace for this conversation
    const trace = this.langfuse.createTrace({
      name: 'chat',
      userId: userContext.userId,
      sessionId: conversationId,
      input: { message: textContent },
      metadata: {
        organizationId: userContext.organizationId,
        userName: userContext.userName,
        intent,
        maxSteps,
      },
    });

    // Log conversation context for debugging
    const isExistingConversation = !!input.conversationId;
    this.logger.log(
      `[Chat] ${isExistingConversation ? 'Continuing' : 'Starting'} conversation ${conversationId}, ` +
        `history: ${history.length} messages, intent: ${intent}, maxSteps: ${maxSteps}`,
    );

    // Fetch memory-enriched context (non-blocking, falls back gracefully)
    const memory = await this.gatewayMemory.getMemory({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      intentType: 'chat',
      query: textContent,
    });

    // Build system prompt with user context and memory
    const systemPrompt = this.buildSystemPrompt(
      userContext,
      memory.systemPromptAddendum || null,
    );

    // Build multimodal content if file parts are present
    const userMessageContent = this.buildMultimodalContent(input);

    // Add user message to history (text only for history storage)
    history.push({ role: 'user', content: textContent });

    this.logger.debug(
      `Chat request from user ${userContext.userId}: ${textContent.substring(0, 50)}...`,
    );

    // Step 3: Build all tools (26 total), then filter by intent
    // Intent-based tool filtering reduces from 26 to 3-8 tools
    const allTools = this.buildTools(userContext, trace, {
      meetingId: input.meetingId,
    });
    const intentTools = this.getToolsForIntent(intent, allTools);

    this.logger.debug(
      `[Chat] Tool filtering: ${Object.keys(intentTools).length} tools selected for intent "${intent}" (from ${Object.keys(allTools).length} total)`,
    );

    // Step 3b: Tool router - pick the most relevant tools within the intent group
    const tools = await this.selectToolsForMessage(
      textContent,
      intent,
      intentTools,
    );

    try {
      // Build messages array - use multimodal content for the last user message if present
      const historyMessages = history.slice(0, -1).map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      }));

      // The last message (current user message) may have multimodal content
      const messages = [
        { role: 'system' as const, content: systemPrompt },
        ...historyMessages,
        { role: 'user' as const, content: userMessageContent },
      ];

      // Log message count being sent to LLM (system + history + current)
      this.logger.debug(
        `[Chat] Sending ${messages.length} messages to LLM (1 system + ${historyMessages.length} history + 1 current), ` +
          `using ${Object.keys(tools).length} tools (filtered from ${Object.keys(allTools).length})`,
      );

      // Create generation span for the LLM call
      const generation = trace?.generation({
        name: 'chat-completion',
        model: DEFAULT_CHAT_MODEL,
        input: messages,
        metadata: {
          toolCount: Object.keys(tools).length,
          totalToolCount: Object.keys(allTools).length,
          intent,
          maxSteps,
        },
      });

      // Step 4-7: Execute with tools (cache check happens inside each tool via getCachedOrExecute)
      // - Check Cache: Each tool checks Redis cache before execution
      // - Execute: Tool runs with maxSteps based on complexity (2 for focused, 4 for general)
      // - Cache Results: Tool results are cached after execution
      // - Stream Response: Chunks yield as they arrive
      const stream = this.aiService.streamChatWithTools({
        model: DEFAULT_CHAT_MODEL,
        messages,
        tools, // Filtered tools based on intent
        maxSteps, // Dynamic: 2 for focused queries, 4 for general
      });

      let fullResponse = '';
      const toolCalls: ToolCallData[] = [];
      const contextSources: ContextSourceRef[] = [];
      const pendingToolArgs = new Map<string, Record<string, unknown>>();
      const startTime = Date.now();

      for await (const event of stream) {
        switch (event.type) {
          case 'tool_call':
            // Store arguments keyed by tool call ID for later pairing with results
            if (event.toolCall?.id) {
              pendingToolArgs.set(
                event.toolCall.id,
                (event.toolCall.arguments ?? {}) as Record<string, unknown>,
              );
            }
            yield {
              type: 'tool_call',
              toolCall: event.toolCall,
            };
            break;

          case 'tool_result': {
            if (!event.toolResult) break;
            const result = event.toolResult.result as Record<string, unknown>;
            const resultSummary =
              this.summarizeToolResultForOpenDecision(result);
            const openByDefault = await this.decideOpenByDefault({
              message: textContent,
              toolName: event.toolResult.name || 'unknown',
              resultSummary,
            });
            const uiResult = { ...result, openByDefault };
            toolCalls.push({
              id: event.toolResult.id,
              toolName: event.toolResult.name || 'unknown',
              arguments: pendingToolArgs.get(event.toolResult.id) ?? {},
              result,
              success: true,
            });
            pendingToolArgs.delete(event.toolResult.id);
            // Extract context sources from tool results
            this.extractContextSources(result, contextSources);
            yield {
              type: 'tool_result',
              toolResult: {
                id: event.toolResult.id,
                result: uiResult,
              },
            };
            break;
          }

          case 'chunk':
            if (event.content) {
              fullResponse += event.content;
              yield { type: 'chunk', content: event.content };
            }
            break;

          case 'error':
            generation?.end({ output: null, statusMessage: event.error });
            trace?.update({ output: { error: event.error } });
            yield { type: 'error', error: event.error };
            break;

          case 'done':
            // Fallback: if tools ran but response is empty/generic, synthesize a summary
            if (toolCalls.length > 0) {
              const failedTools = toolCalls.filter(
                (t) => t.result && 'error' in t.result,
              );
              const allToolsFailed = failedTools.length === toolCalls.length;
              const summary = buildToolSummary(toolCalls);

              if (!fullResponse) {
                const fallback = buildFallbackResponse(
                  toolCalls,
                  allToolsFailed,
                );
                yield { type: 'chunk', content: fallback };
                fullResponse = fallback;
              } else if (summary && isGenericResponse(fullResponse)) {
                const appended = `\n\n${summary}`;
                yield { type: 'chunk', content: appended };
                fullResponse = `${fullResponse}${appended}`;
              }
            }

            // End the generation span
            generation?.end({
              output: fullResponse,
              metadata: { toolCalls },
            });

            // Update trace with final output
            trace?.update({
              output: { response: fullResponse, toolCalls },
            });

            // Save conversation history
            if (fullResponse) {
              history.push({ role: 'assistant', content: fullResponse });
              await this.saveConversationHistory(conversationId, history);
            }

            // Publish to context graph
            this.contextGraph
              .publishChatCompleted({
                traceId: trace?.id ?? conversationId,
                conversationId,
                userId: userContext.userId,
                organizationId: userContext.organizationId,
                model: DEFAULT_CHAT_MODEL,
                input: textContent,
                output: fullResponse,
                duration: Date.now() - startTime,
                toolCalls,
                contextSources,
              })
              .catch((err) =>
                this.logger.error(
                  'Failed to publish chat.completed event',
                  err,
                ),
              );

            // Flush Langfuse events
            this.langfuse.flush().catch(() => {});

            yield { type: 'done', content: conversationId };
            break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Chat streaming error: ${message}`);
      trace?.update({ output: { error: message } });
      this.langfuse.flush().catch(() => {});
      yield { type: 'error', error: 'Failed to generate response' };
    }
  }

  /**
   * Get task mutation tools (prepare + confirm) for use in QA/meeting context
   */
  getTaskMutationTools(
    userContext: UserContext,
  ): Record<string, ToolDefinition> {
    const all = this.buildTools(userContext);
    const keys = [
      'prepareCreateTask',
      'prepareBulkCreateTasks',
      'prepareUpdateTask',
      'prepareAssignTask',
      'confirmAction',
      'getTaskSuggestions',
    ] as const;
    const out: Record<string, ToolDefinition> = {};
    for (const k of keys) {
      if (all[k]) out[k] = all[k];
    }
    return out;
  }

  /**
   * Build tools for AI to use
   */
  private buildTools(
    userContext: UserContext,
    trace?: ReturnType<LangfuseService['createTrace']>,
    sessionContext?: { meetingId?: string },
  ): Record<string, ToolDefinition> {
    // Helper to wrap tool execution with Langfuse span
    const wrapWithSpan = <T>(
      toolName: string,
      fn: (args: unknown) => Promise<T>,
    ) => {
      return async (args: unknown): Promise<T> => {
        const span = trace?.span({
          name: `tool:${toolName}`,
          input: args,
        });
        try {
          const result = await fn(args);
          span?.end({ output: result });
          return result;
        } catch (error) {
          span?.end({ output: null, statusMessage: String(error) });
          throw error;
        }
      };
    };

    return {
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
        execute: wrapWithSpan(
          'getUpcomingCalendarEvents',
          async (args: unknown) => {
            const { hoursAhead } = args as { hoursAhead: number };
            const cacheKey = `tool:calendar:upcoming:${userContext.userId}:${hoursAhead}`;
            return this.getCachedOrExecute(cacheKey, 60, () =>
              this.executeCalendarTool(userContext, hoursAhead),
            );
          },
        ),
      },

      getCalendarEventsForDate: {
        description:
          'Get calendar events for a specific date (today, tomorrow, yesterday, or YYYY-MM-DD). Use when the user asks about a specific day.',
        inputSchema: z.object({
          date: z
            .string()
            .optional()
            .describe('ISO date (YYYY-MM-DD). Defaults to today.'),
        }),
        execute: wrapWithSpan(
          'getCalendarEventsForDate',
          async (args: unknown) => {
            const { date } = args as { date?: string };
            const cacheKey = `tool:calendar:${userContext.userId}:${date || 'today'}`;
            return this.getCachedOrExecute(cacheKey, 60, () =>
              this.executeCalendarDateTool(userContext, date),
            );
          },
        ),
      },

      prepareCreateCalendarEvent: {
        description:
          'Prepare a calendar event for user confirmation. Use when the user asks to create, book, or schedule a calendar event (meeting, appointment). Returns a preview — does NOT create until user confirms.',
        inputSchema: z.object({
          title: z.string().describe('Event title'),
          startTime: z
            .string()
            .describe(
              'Start time in ISO 8601 format (e.g. 2025-02-16T14:00:00.000Z)',
            ),
          endTime: z
            .string()
            .describe(
              'End time in ISO 8601 format (e.g. 2025-02-16T15:00:00.000Z)',
            ),
          attendees: z
            .array(z.string())
            .optional()
            .describe('Attendee email addresses'),
          description: z.string().optional().describe('Event description'),
          location: z.string().optional().describe('Event location'),
        }),
        execute: wrapWithSpan('prepareCreateCalendarEvent', (args: unknown) =>
          this.executePrepareCreateCalendarEvent(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      prepareUpdateCalendarEvent: {
        description:
          'Prepare changes to an existing calendar event for user confirmation. Use when the user asks to update, reschedule, or modify an event. Event ID from getUpcomingCalendarEvents or getCalendarEventsForDate.',
        inputSchema: z.object({
          eventId: z
            .string()
            .describe(
              'Event ID from calendar events list (getUpcomingCalendarEvents or getCalendarEventsForDate)',
            ),
          title: z.string().optional().describe('New event title'),
          startTime: z
            .string()
            .optional()
            .describe('New start time in ISO 8601 format'),
          endTime: z
            .string()
            .optional()
            .describe('New end time in ISO 8601 format'),
          attendees: z
            .array(z.string())
            .optional()
            .describe('New attendee email addresses'),
          description: z.string().optional().describe('New event description'),
          location: z.string().optional().describe('New event location'),
        }),
        execute: wrapWithSpan('prepareUpdateCalendarEvent', (args: unknown) =>
          this.executePrepareUpdateCalendarEvent(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      prepareCreateEmail: {
        description:
          'Prepare an email for user confirmation. Use when the user asks to send, compose, or email someone. Returns a preview — does NOT send until user confirms.',
        inputSchema: z.object({
          to: z.array(z.string()).min(1).describe('Recipient email addresses'),
          subject: z.string().min(1).describe('Email subject'),
          body: z.string().min(1).describe('Email body (plain text)'),
          cc: z.array(z.string()).optional().describe('CC recipients'),
          bcc: z.array(z.string()).optional().describe('BCC recipients'),
        }),
        execute: wrapWithSpan('prepareCreateEmail', (args: unknown) =>
          this.executePrepareCreateEmail(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      getRecentMeetings: {
        description:
          'Get recent Collabute-recorded meetings (titles, dates, participants). Use when the user wants a recap or list of recent meetings.',
        inputSchema: z.object({
          limit: z
            .number()
            .min(1)
            .max(10)
            .default(5)
            .describe('Number of meetings to return'),
        }),
        execute: wrapWithSpan('getRecentMeetings', async (args: unknown) => {
          const { limit } = args as { limit: number };
          const cacheKey = `tool:meetings:recent:${userContext.userId}:${limit}`;
          return this.getCachedOrExecute(cacheKey, 120, () =>
            this.executeMeetingsTool(userContext, limit),
          );
        }),
      },

      getMeetingSummary: {
        description:
          'Get detailed summary of a specific meeting (topics, decisions, action items). Use when the user asks to summarize a meeting.',
        inputSchema: z.object({
          meetingId: z
            .string()
            .optional()
            .describe('Meeting ID to fetch. Omit to get most recent meeting.'),
        }),
        execute: wrapWithSpan('getMeetingSummary', async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          const cacheKey = `tool:meeting:summary:${userContext.userId}:${meetingId || 'recent'}`;
          return this.getCachedOrExecute(cacheKey, 300, () =>
            this.executeMeetingSummaryTool(userContext, meetingId),
          );
        }),
      },

      searchMeetings: {
        description:
          'Search recorded meetings by keyword. Use when the user references a topic/name and needs the matching meeting.',
        inputSchema: z.object({
          query: z
            .string()
            .min(1)
            .describe('Keyword to search in meeting titles'),
          limit: z
            .number()
            .min(1)
            .max(10)
            .default(5)
            .describe('Maximum meetings to return'),
        }),
        execute: wrapWithSpan('searchMeetings', async (args: unknown) => {
          const { query, limit } = args as { query: string; limit: number };
          return this.executeSearchMeetingsTool(userContext, query, limit);
        }),
      },

      searchEmails: {
        description:
          'Search Gmail inbox (supports from:, subject:, newer_than:Nd|Nm|Ny, or keywords). Use newer_than with days (d), months (m), or years (y).',
        inputSchema: z.object({
          query: z
            .string()
            .min(1)
            .describe(
              'Search query — extract relevant keywords from the user message.',
            ),
          maxResults: z
            .number()
            .min(1)
            .max(20)
            .default(10)
            .describe('Maximum emails to return'),
        }),
        execute: wrapWithSpan('searchEmails', async (args: unknown) => {
          const { query, maxResults } = args as {
            query: string;
            maxResults: number;
          };
          const normalizedQuery = normalizeGmailSearchQuery(
            query.replace(
              /newer_than:(\d+)w/gi,
              (_match, weeks) => `newer_than:${Number(weeks) * 7}d`,
            ),
          );
          return this.executeGmailTool(
            userContext,
            normalizedQuery,
            maxResults,
          );
        }),
      },

      getTaskSuggestions: {
        description:
          'Get AI-suggested action items extracted from meeting transcripts. Use when the user asks for action items or next steps from meetings.',
        inputSchema: z.object({
          meetingId: z
            .string()
            .optional()
            .describe(
              'Specific meeting ID to get suggestions from. Omit for recent pending suggestions.',
            ),
        }),
        execute: wrapWithSpan('getTaskSuggestions', async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          return this.executeTaskSuggestionsTool(userContext, meetingId);
        }),
      },

      getProjectStatus: {
        description:
          'Get project health metrics from Linear (task counts by status and priority). Use when the user asks for overall project status.',
        inputSchema: z.object({}),
        execute: wrapWithSpan('getProjectStatus', async () => {
          const cacheKey = `tool:project:status:${userContext.organizationId}`;
          return this.getCachedOrExecute(cacheKey, 30, () =>
            this.executeProjectStatusTool(userContext),
          );
        }),
      },

      getTaskCreationContext: {
        description:
          'Get rich context for creating a task: Neo4j user context (meetings, decisions, topics), meeting summary, task suggestions, project status, and your tasks. Call this BEFORE prepareCreateTask to write intelligent descriptions.',
        inputSchema: z.object({
          meetingId: z
            .string()
            .optional()
            .describe(
              'Meeting ID when in meeting view or when task relates to a specific meeting. Omit for general task creation.',
            ),
        }),
        execute: wrapWithSpan(
          'getTaskCreationContext',
          async (args: unknown) => {
            const { meetingId: argMeetingId } = args as { meetingId?: string };
            const meetingId =
              argMeetingId ?? sessionContext?.meetingId ?? undefined;
            const cacheKey = `tool:task:creation:ctx:${userContext.userId}:${userContext.organizationId}:${meetingId ?? 'none'}`;
            return this.getCachedOrExecute(cacheKey, 30, () =>
              this.executeTaskCreationContextTool(userContext, meetingId),
            );
          },
        ),
      },

      getMyTasks: {
        description:
          'Get tasks assigned to the current user from Linear. Use when the user asks for their tasks or personal task list.',
        inputSchema: z.object({
          includeCompleted: z
            .boolean()
            .default(false)
            .describe('Include completed/cancelled tasks'),
          limit: z
            .number()
            .min(1)
            .max(20)
            .default(10)
            .describe('Maximum tasks to return'),
        }),
        execute: wrapWithSpan('getMyTasks', async (args: unknown) => {
          const { includeCompleted, limit } = args as {
            includeCompleted: boolean;
            limit: number;
          };
          const cacheKey = `tool:tasks:my:${userContext.userId}:${includeCompleted}:${limit}`;
          return this.getCachedOrExecute(cacheKey, 30, () =>
            this.executeMyTasksTool(userContext, includeCompleted, limit),
          );
        }),
      },

      getRecentActivity: {
        description:
          'Get recently updated tasks from Linear. Use when the user asks what changed recently or recent task updates.',
        inputSchema: z.object({
          hoursAgo: z
            .number()
            .min(1)
            .max(168)
            .default(24)
            .describe('Look back period in hours'),
          limit: z
            .number()
            .min(1)
            .max(20)
            .default(10)
            .describe('Maximum tasks to return'),
        }),
        execute: wrapWithSpan('getRecentActivity', async (args: unknown) => {
          const { hoursAgo, limit } = args as {
            hoursAgo: number;
            limit: number;
          };
          return this.executeRecentActivityTool(userContext, hoursAgo, limit);
        }),
      },

      getOverdueTasks: {
        description:
          'Get overdue tasks from Linear (past due, not completed). Use when the user asks about overdue or late tasks.',
        inputSchema: z.object({
          limit: z
            .number()
            .min(1)
            .max(50)
            .default(20)
            .describe('Maximum tasks to return'),
        }),
        execute: wrapWithSpan('getOverdueTasks', async (args: unknown) => {
          const { limit } = args as { limit: number };
          const cacheKey = `tool:tasks:overdue:${userContext.userId}:${limit}`;
          return this.getCachedOrExecute(cacheKey, 30, () =>
            this.executeOverdueTasksTool(userContext, limit),
          );
        }),
      },

      searchTasks: {
        description:
          'Search and filter tasks from Linear by status and/or priority. Use when the user wants specific tasks by criteria.',
        inputSchema: z.object({
          status: z
            .enum([
              'BACKLOG',
              'TODO',
              'IN_PROGRESS',
              'IN_REVIEW',
              'DONE',
              'CANCELLED',
            ])
            .optional()
            .describe('Filter by task status'),
          priority: z
            .enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'])
            .optional()
            .describe('Filter by priority level'),
          limit: z
            .number()
            .min(1)
            .max(50)
            .default(20)
            .describe('Maximum tasks to return'),
        }),
        execute: wrapWithSpan('searchTasks', async (args: unknown) => {
          const { status, priority, limit } = args as {
            status?: string;
            priority?: string;
            limit: number;
          };
          return this.executeSearchTasksTool(userContext, {
            status,
            priority,
            limit,
          });
        }),
      },

      // ========================================================================
      // Mutation Tools (require user confirmation - prepare + confirm pattern)
      // ========================================================================

      prepareCreateTask: {
        description:
          'Prepare a new Linear task for creation. Returns a preview for user confirmation. Use when user asks to create a task, add a todo, or make a new issue. Do NOT execute — user must confirm in UI.',
        inputSchema: z.object({
          title: z.string().min(1).max(200).describe('Task title'),
          description: z
            .string()
            .optional()
            .describe('Task description (markdown supported)'),
          priority: z
            .enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'])
            .optional()
            .describe('Task priority'),
          assigneeEmail: z
            .string()
            .email()
            .optional()
            .describe('Email of user to assign'),
          dueDate: z
            .string()
            .optional()
            .describe('Due date in ISO format (YYYY-MM-DD or full ISO)'),
          projectId: z.string().optional().describe('Linear team/project ID'),
        }),
        execute: wrapWithSpan('prepareCreateTask', (args: unknown) =>
          this.executePrepareCreateTask(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      prepareBulkCreateTasks: {
        description:
          'Prepare multiple Linear tasks for creation. Returns previews for user confirmation. Use when user asks to create multiple tasks at once (max 10).',
        inputSchema: z.object({
          tasks: z
            .array(
              z.object({
                title: z.string().min(1).max(200),
                description: z.string().optional(),
                priority: z
                  .enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'])
                  .optional(),
                assigneeEmail: z.string().email().optional(),
                dueDate: z.string().optional(),
                projectId: z.string().optional(),
              }),
            )
            .min(1)
            .max(10)
            .describe('Array of tasks to create'),
        }),
        execute: wrapWithSpan('prepareBulkCreateTasks', (args: unknown) =>
          this.executePrepareBulkCreateTasks(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      prepareUpdateTask: {
        description:
          'Prepare changes to an existing Linear task. Returns a preview for user confirmation. Use when user asks to update task fields (priority, status, due date, etc.).',
        inputSchema: z.object({
          taskIdentifier: z
            .string()
            .describe('Task ID or key (e.g., ENG-123 or internal task ID)'),
          title: z.string().optional(),
          description: z.string().optional(),
          priority: z
            .enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'])
            .optional(),
          status: z
            .enum([
              'BACKLOG',
              'TODO',
              'IN_PROGRESS',
              'IN_REVIEW',
              'DONE',
              'CANCELLED',
            ])
            .optional(),
          dueDate: z.string().optional(),
        }),
        execute: wrapWithSpan('prepareUpdateTask', (args: unknown) =>
          this.executePrepareUpdateTask(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      prepareAssignTask: {
        description:
          'Prepare to assign a Linear task to a team member. Returns a preview for user confirmation.',
        inputSchema: z.object({
          taskIdentifier: z.string().describe('Task ID or key'),
          assigneeEmail: z.string().email().describe('Email of user to assign'),
        }),
        execute: wrapWithSpan('prepareAssignTask', (args: unknown) =>
          this.executePrepareAssignTask(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      confirmAction: {
        description:
          'Execute a previously prepared task or calendar event action after user confirmation. ONLY call when user explicitly confirms (e.g., "yes", "confirm", "create it"). Never call without user saying they want to proceed.',
        inputSchema: z.object({
          pendingId: z.string().describe('The pendingId from the prepare step'),
          confirmed: z
            .boolean()
            .describe('True if user confirmed, false if cancelled'),
          modifications: z
            .record(z.string(), z.unknown())
            .optional()
            .describe('User edits to apply before execution'),
        }),
        execute: wrapWithSpan('confirmAction', (args: unknown) =>
          this.executeConfirmAction(
            userContext,
            args as Record<string, unknown>,
          ),
        ),
      },

      // ========================================================================
      // Slack Tools
      // ========================================================================

      getSlackConversations: {
        description:
          'Get recent messages from a Slack channel or DM. Use when the user asks about recent Slack messages in a channel.',
        inputSchema: z.object({
          channelId: z
            .string()
            .describe(
              'Slack channel ID (e.g., C01234567). Get from listSlackChannels if unknown.',
            ),
          limit: z
            .number()
            .min(1)
            .max(50)
            .default(20)
            .describe('Number of messages to fetch'),
        }),
        execute: wrapWithSpan(
          'getSlackConversations',
          async (args: unknown) => {
            const { channelId, limit } = args as {
              channelId: string;
              limit: number;
            };
            return this.executeSlackConversationsTool(
              userContext,
              channelId,
              limit,
            );
          },
        ),
      },

      searchSlackMessages: {
        description:
          'Search Slack messages across the workspace by keyword. Use when the user asks to find messages by topic.',
        inputSchema: z.object({
          query: z
            .string()
            .min(1)
            .describe('Search query - keywords or phrase to search for'),
          channelId: z
            .string()
            .optional()
            .describe('Optional: limit search to specific channel'),
          limit: z
            .number()
            .min(1)
            .max(50)
            .default(20)
            .describe('Maximum results to return'),
        }),
        execute: wrapWithSpan('searchSlackMessages', async (args: unknown) => {
          const { query, channelId, limit } = args as {
            query: string;
            channelId?: string;
            limit: number;
          };
          return this.executeSlackSearchTool(
            userContext,
            query,
            channelId,
            limit,
          );
        }),
      },

      listSlackChannels: {
        description:
          'List Slack channels the user has access to (names and IDs). Use when the user asks which channels exist.',
        inputSchema: z.object({
          includePrivate: z
            .boolean()
            .default(true)
            .describe('Include private channels'),
        }),
        execute: wrapWithSpan('listSlackChannels', async (args: unknown) => {
          const { includePrivate } = args as { includePrivate: boolean };
          const cacheKey = `tool:slack:channels:${userContext.organizationId}:${includePrivate}`;
          return this.getCachedOrExecute(cacheKey, 180, () =>
            this.executeSlackListChannelsTool(userContext, includePrivate),
          );
        }),
      },

      getSlackChannelInfo: {
        description:
          'Get details about a Slack channel (topic, purpose, member count). Use when the user asks about a specific channel.',
        inputSchema: z.object({
          channelId: z.string().describe('Slack channel ID'),
        }),
        execute: wrapWithSpan('getSlackChannelInfo', async (args: unknown) => {
          const { channelId } = args as { channelId: string };
          return this.executeSlackChannelInfoTool(userContext, channelId);
        }),
      },

      listSlackUsers: {
        description:
          'List Slack workspace members (names, emails, IDs). Use when the user asks about Slack members.',
        inputSchema: z.object({
          limit: z
            .number()
            .min(1)
            .max(200)
            .default(100)
            .describe('Maximum users to return'),
        }),
        execute: wrapWithSpan('listSlackUsers', async (args: unknown) => {
          const { limit } = args as { limit: number };
          return this.executeSlackListUsersTool(userContext, limit);
        }),
      },

      getSlackUserInfo: {
        description:
          'Get details about a specific Slack user. Use when the user asks about a person in Slack.',
        inputSchema: z.object({
          userId: z.string().describe('Slack user ID (e.g., U01234567)'),
        }),
        execute: wrapWithSpan('getSlackUserInfo', async (args: unknown) => {
          const { userId } = args as { userId: string };
          return this.executeSlackUserInfoTool(userContext, userId);
        }),
      },

      getSlackThreadReplies: {
        description:
          'Get replies in a Slack thread. Use when the user asks to see a thread conversation.',
        inputSchema: z.object({
          channelId: z
            .string()
            .describe('Slack channel ID where the thread is'),
          threadTs: z
            .string()
            .describe('Thread timestamp (ts) of the parent message'),
          limit: z
            .number()
            .min(1)
            .max(100)
            .default(50)
            .describe('Maximum replies to return'),
        }),
        execute: wrapWithSpan(
          'getSlackThreadReplies',
          async (args: unknown) => {
            const { channelId, threadTs, limit } = args as {
              channelId: string;
              threadTs: string;
              limit: number;
            };
            return this.executeSlackThreadRepliesTool(
              userContext,
              channelId,
              threadTs,
              limit,
            );
          },
        ),
      },

      sendSlackMessage: {
        description:
          'Send a message to a Slack channel or DM. Only use when the user explicitly asks to send a message.',
        inputSchema: z.object({
          channelId: z.string().describe('Slack channel ID to send to'),
          text: z.string().min(1).max(4000).describe('Message text to send'),
          threadTs: z
            .string()
            .optional()
            .describe('Optional: thread timestamp to reply to'),
        }),
        execute: wrapWithSpan('sendSlackMessage', async (args: unknown) => {
          const { channelId, text, threadTs } = args as {
            channelId: string;
            text: string;
            threadTs?: string;
          };
          return this.executeSlackSendMessageTool(
            userContext,
            channelId,
            text,
            threadTs,
          );
        }),
      },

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
          return this.getCachedOrExecute(cacheKey, 300, () =>
            this.executeProductInsightsTool(
              userContext,
              insightType,
              timeRange,
            ),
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
        execute: wrapWithSpan(
          'getBuildRecommendations',
          async (args: unknown) => {
            const { limit, priority } = args as {
              limit: number;
              priority?: string;
            };
            return this.executeBuildRecommendationsTool(
              userContext,
              limit,
              priority,
            );
          },
        ),
      },

      searchFeedback: {
        description:
          'Search user feedback, interviews, and support conversations by keyword or theme. Use when the user asks to find feedback by topic.',
        inputSchema: z.object({
          query: z
            .string()
            .min(1)
            .describe('Search query - keywords, themes, or topics'),
          sourceType: z
            .enum(['interview', 'survey', 'support_ticket', 'canny', 'all'])
            .optional()
            .describe('Filter by feedback source'),
          limit: z
            .number()
            .min(1)
            .max(50)
            .default(20)
            .describe('Maximum results to return'),
        }),
        execute: wrapWithSpan('searchFeedback', async (args: unknown) => {
          const { query, sourceType, limit } = args as {
            query: string;
            sourceType?: string;
            limit: number;
          };
          return this.executeSearchFeedbackTool(
            userContext,
            query,
            sourceType,
            limit,
          );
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
          return this.executeGetFeedbackTool(userContext, feedbackId);
        }),
      },

      getPainPointDetails: {
        description:
          'Get detailed information about a specific pain point (frequency, trends, related feedback). Use when the user asks about a pain point.',
        inputSchema: z.object({
          insightId: z
            .string()
            .describe('Product insight ID for the pain point'),
        }),
        execute: wrapWithSpan('getPainPointDetails', async (args: unknown) => {
          const { insightId } = args as { insightId: string };
          return this.executePainPointTool(userContext, insightId);
        }),
      },

      getFeatureRequestDetails: {
        description:
          'Get detailed information about a feature request (demand signals, quotes, related feedback). Use when the user asks about a feature request.',
        inputSchema: z.object({
          insightId: z
            .string()
            .describe('Product insight ID for the feature request'),
        }),
        execute: wrapWithSpan(
          'getFeatureRequestDetails',
          async (args: unknown) => {
            const { insightId } = args as { insightId: string };
            return this.executeFeatureRequestTool(userContext, insightId);
          },
        ),
      },

      // Linear Agent Tools - for issue management from Linear
      createLinearSubIssue: {
        description:
          'Create a sub-issue under a Linear issue. Use when the user asks to break down an issue or create child tasks.',
        inputSchema: z.object({
          parentIssueId: z
            .string()
            .describe('Parent issue ID to create sub-issue under'),
          title: z.string().describe('Title for the new sub-issue'),
          description: z
            .string()
            .optional()
            .describe('Description for the sub-issue'),
          priority: z
            .number()
            .min(0)
            .max(4)
            .optional()
            .describe(
              'Priority (0=no priority, 1=urgent, 2=high, 3=medium, 4=low)',
            ),
        }),
        execute: wrapWithSpan('createLinearSubIssue', async (args: unknown) => {
          const { parentIssueId, title, description, priority } = args as {
            parentIssueId: string;
            title: string;
            description?: string;
            priority?: number;
          };
          return this.executeCreateSubIssueTool(
            userContext,
            parentIssueId,
            title,
            description,
            priority,
          );
        }),
      },

      updateLinearIssue: {
        description:
          'Update a Linear issue (title, description, status, priority, or add comment). Use when the user asks to modify an issue.',
        inputSchema: z.object({
          issueId: z.string().describe('Issue ID to update'),
          title: z.string().optional().describe('New title for the issue'),
          description: z.string().optional().describe('New description'),
          priority: z
            .number()
            .min(0)
            .max(4)
            .optional()
            .describe('New priority'),
          addComment: z
            .string()
            .optional()
            .describe('Comment to add to the issue'),
        }),
        execute: wrapWithSpan('updateLinearIssue', async (args: unknown) => {
          const { issueId, title, description, priority, addComment } =
            args as {
              issueId: string;
              title?: string;
              description?: string;
              priority?: number;
              addComment?: string;
            };
          return this.executeUpdateIssueTool(
            userContext,
            issueId,
            title,
            description,
            priority,
            addComment,
          );
        }),
      },

      findRelatedMeetings: {
        description:
          'Find meetings related to a topic, issue, or keyword. Use when looking for meeting context for an issue.',
        inputSchema: z.object({
          query: z
            .string()
            .describe('Search query (issue title, topic, or keywords)'),
          limit: z
            .number()
            .min(1)
            .max(10)
            .default(5)
            .describe('Maximum meetings to return'),
        }),
        execute: wrapWithSpan('findRelatedMeetings', async (args: unknown) => {
          const { query, limit } = args as { query: string; limit: number };
          return this.executeFindRelatedMeetingsTool(userContext, query, limit);
        }),
      },

      getIssueContext: {
        description:
          'Get full context for a Linear issue (sub-issues, parent issue, related meetings). Use to understand issue context.',
        inputSchema: z.object({
          issueId: z.string().describe('Linear issue ID to get context for'),
        }),
        execute: wrapWithSpan('getIssueContext', async (args: unknown) => {
          const { issueId } = args as { issueId: string };
          return this.executeGetIssueContextTool(userContext, issueId);
        }),
      },
    };
  }

  /**
   * Execute calendar tool - fetches upcoming events
   */
  private async executeCalendarTool(
    userContext: UserContext,
    hoursAhead: unknown,
  ) {
    // Defensive validation - ensure hoursAhead is a valid positive number
    const validHours =
      typeof hoursAhead === 'number' && !isNaN(hoursAhead) && hoursAhead > 0
        ? Math.min(hoursAhead, 168)
        : 48;

    try {
      // Sync calendar first to get fresh data
      let syncError: string | null = null;
      try {
        const syncResult = await this.calendarService.syncUserCalendar(
          userContext.userId,
          userContext.organizationId,
        );

        // Check if sync had errors (like no connection)
        if (syncResult.errors.length > 0) {
          syncError = syncResult.errors.join('; ');
          this.logger.warn(`Calendar sync had errors: ${syncError}`);
        }
      } catch (err) {
        syncError = err instanceof Error ? err.message : 'Sync failed';
        this.logger.warn(`Calendar sync failed: ${syncError}`);
      }

      // If sync failed due to no connection, return helpful message
      if (syncError) {
        const notConnectedErrors = [
          'No valid access token',
          'not_installed',
          'not_connected',
        ];
        const isNotConnected = notConnectedErrors.some((e) =>
          syncError!.includes(e),
        );

        if (isNotConnected) {
          this.logger.debug('Calendar not connected, returning early');
          return {
            type: 'calendar_events',
            events: [],
            notConnected: true,
            error:
              'Google Calendar is not connected. Please connect your calendar in Settings > Integrations.',
          };
        }
      }

      let events = await this.calendarService.getUpcomingEvents(
        userContext.userId,
        validHours * 60,
      );

      // If no events found, try a full sync (incremental sync might have missed events)
      if (events.length === 0) {
        this.logger.debug('No events found, forcing full sync');
        await this.calendarService.forceFullSync(userContext.userId);
        await this.calendarService.syncUserCalendar(
          userContext.userId,
          userContext.organizationId,
        );
        events = await this.calendarService.getUpcomingEvents(
          userContext.userId,
          validHours * 60,
        );
      }

      const toValidDate = this.toValidDate;

      // Safely serialize dates with validation
      const serializedEvents = events
        .map((e) => {
          const startTime = toValidDate(e.startTime);
          const endTime = toValidDate(e.endTime);
          if (!startTime || !endTime) {
            this.logger.warn(`Skipping event ${e.id} with invalid date`);
            return null;
          }
          return {
            id: e.id,
            title: e.title,
            startTime: startTime.toISOString(),
            endTime: endTime.toISOString(),
            meetingUrl: e.meetingUrl || null,
            attendeeCount: e.attendees?.length || 0,
          };
        })
        .filter((e): e is NonNullable<typeof e> => e !== null);

      return {
        type: 'calendar_events',
        events: serializedEvents,
      };
    } catch (error) {
      this.logger.error(`Calendar tool error: ${error}`);
      return {
        type: 'calendar_events',
        events: [],
        error: 'Failed to fetch calendar events. Please try again.',
      };
    }
  }

  /**
   * Parse relative date strings (today, tomorrow, yesterday) or ISO dates
   */
  private parseRelativeDate(dateStr?: string): Date | undefined {
    if (!dateStr) return undefined;

    const normalized = dateStr.toLowerCase().trim();
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    switch (normalized) {
      case 'today':
        return today;
      case 'tomorrow':
        return new Date(today.getTime() + 24 * 60 * 60 * 1000);
      case 'yesterday':
        return new Date(today.getTime() - 24 * 60 * 60 * 1000);
      default: {
        const parsed = new Date(dateStr);
        return isNaN(parsed.getTime()) ? undefined : parsed;
      }
    }
  }

  /**
   * Execute calendar date tool - fetches events for a specific date (past + future)
   */
  private async executeCalendarDateTool(
    userContext: UserContext,
    dateStr?: string,
  ) {
    try {
      const date = this.parseRelativeDate(dateStr);

      // Validate date if provided but invalid
      if (dateStr && !date) {
        return {
          type: 'calendar_events_for_date',
          events: [],
          error:
            'Invalid date format. Use YYYY-MM-DD or relative terms (today, tomorrow, yesterday).',
        };
      }

      const events = await this.calendarService.getEventsForDate(
        userContext.userId,
        date,
      );

      // Helper to safely parse and validate dates
      const toValidDate = (value: unknown): Date | null => {
        if (!value) return null;
        const d = value instanceof Date ? value : new Date(value as string);
        return isNaN(d.getTime()) ? null : d;
      };

      const targetDate = date ?? new Date();
      const serializedEvents = events
        .map((e) => {
          const startTime = toValidDate(e.startTime);
          const endTime = toValidDate(e.endTime);
          if (!startTime || !endTime) {
            this.logger.warn(`Skipping event ${e.id} with invalid date`);
            return null;
          }
          return {
            id: e.id,
            title: e.title,
            startTime: startTime.toISOString(),
            endTime: endTime.toISOString(),
            meetingUrl: e.meetingUrl || null,
            attendeeCount: e.attendees?.length || 0,
          };
        })
        .filter((e): e is NonNullable<typeof e> => e !== null);

      return {
        type: 'calendar_events_for_date',
        date: targetDate.toISOString().split('T')[0],
        events: serializedEvents,
      };
    } catch (error) {
      this.logger.error(`Calendar date tool error: ${error}`);
      return {
        type: 'calendar_events_for_date',
        events: [],
        error: 'Failed to fetch calendar events. Please try again.',
      };
    }
  }

  /**
   * Execute meetings tool - fetches recent meetings
   */
  private async executeMeetingsTool(userContext: UserContext, limit: number) {
    try {
      const result = await this.meetingsService.findAll(
        userContext.organizationId,
        { page: 1, limit },
      );

      // Helper to safely serialize dates
      const safeISOString = (date: Date | null | undefined): string | null => {
        if (!date || !(date instanceof Date) || isNaN(date.getTime())) {
          return null;
        }
        return date.toISOString();
      };

      return {
        type: 'meetings',
        meetings: result.meetings.map((m) => ({
          id: m.id,
          title: m.title || 'Untitled Meeting',
          status: m.status,
          actualStart: safeISOString(m.actualStart),
          scheduledStart: safeISOString(m.scheduledStart),
          createdAt: safeISOString(m.createdAt) || new Date().toISOString(),
          participantCount: m.participantCount || 0,
          hasTranscription: m.hasTranscription || false,
        })),
      };
    } catch (error) {
      this.logger.error(`Meetings tool error: ${error}`);
      return {
        type: 'meetings',
        meetings: [],
        error: 'Failed to fetch meetings',
      };
    }
  }

  /**
   * Execute meeting summary tool - fetches meeting details with summary
   */
  private async executeMeetingSummaryTool(
    userContext: UserContext,
    meetingId?: string,
  ) {
    // Helper to safely serialize dates
    const safeISOString = (date: Date | null | undefined): string | null => {
      if (!date || !(date instanceof Date) || isNaN(date.getTime())) {
        return null;
      }
      return date.toISOString();
    };

    try {
      let targetMeetingId = meetingId;

      // If no meeting ID provided, get the most recent meeting
      if (!targetMeetingId) {
        const result = await this.meetingsService.findAll(
          userContext.organizationId,
          { page: 1, limit: 1 },
        );

        if (result.meetings.length === 0) {
          return {
            type: 'meeting_summary',
            meeting: null,
            error: 'No meetings found',
          };
        }

        targetMeetingId = result.meetings[0].id;
      }

      const meeting = await this.meetingsService.findById(
        targetMeetingId,
        userContext.organizationId,
      );

      return {
        type: 'meeting_summary',
        meeting: {
          id: meeting.id,
          title: meeting.title || 'Untitled Meeting',
          status: meeting.status,
          actualStart: safeISOString(meeting.actualStart),
          scheduledStart: safeISOString(meeting.scheduledStart),
          createdAt:
            safeISOString(meeting.createdAt) || new Date().toISOString(),
          participantCount: meeting.participants.length,
          hasTranscription: meeting.hasTranscription,
          brief: meeting.brief,
        },
      };
    } catch (error) {
      this.logger.error(`Meeting summary tool error: ${error}`);
      return {
        type: 'meeting_summary',
        meeting: null,
        error: 'Failed to fetch meeting details',
      };
    }
  }

  /**
   * Execute search meetings tool - searches meetings by title keyword
   */
  private async executeSearchMeetingsTool(
    userContext: UserContext,
    query: string,
    limit: number,
  ) {
    try {
      // Fetch a larger set and filter by title keyword
      const result = await this.meetingsService.findAll(
        userContext.organizationId,
        { page: 1, limit: 20 },
      );

      const queryLower = query.toLowerCase();
      const matched = result.meetings
        .filter((m) => m.title?.toLowerCase().includes(queryLower))
        .slice(0, limit);

      const safeISOString = (date: Date | null | undefined): string | null => {
        if (!date || !(date instanceof Date) || isNaN(date.getTime()))
          return null;
        return date.toISOString();
      };

      return {
        type: 'meeting_search',
        query,
        meetings: matched.map((m) => ({
          id: m.id,
          title: m.title || 'Untitled Meeting',
          status: m.status,
          actualStart: safeISOString(m.actualStart),
          createdAt: safeISOString(m.createdAt) || new Date().toISOString(),
          participantCount: m.participantCount || 0,
          hasTranscription: m.hasTranscription || false,
        })),
        total: matched.length,
      };
    } catch (error) {
      this.logger.error(`Search meetings tool error: ${error}`);
      return {
        type: 'meeting_search',
        query,
        meetings: [],
        total: 0,
        error: 'Failed to search meetings',
      };
    }
  }

  /**
   * Execute Gmail tool - searches emails
   */
  private async executeGmailTool(
    userContext: UserContext,
    query: string,
    maxResults: number,
  ) {
    // Check if Gmail is connected first
    const connectionStatus = await this.checkGmailConnection(
      userContext.userId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('emails', 'GMAIL');
    }

    try {
      const result = await this.gmailService.searchEmails(
        userContext.userId,
        query,
        maxResults,
      );

      if (result.messages.length === 0) {
        return {
          type: 'emails',
          emails: [],
          query,
          message: 'No emails found matching your search.',
        };
      }

      return {
        type: 'emails',
        emails: result.messages.map((m) => ({
          subject: m.subject,
          from: m.from,
          date: m.date.toISOString(),
          snippet: m.snippet,
        })),
        resultCount: result.resultSizeEstimate,
      };
    } catch (error) {
      this.logger.error(`Gmail tool error: ${error}`);
      return {
        type: 'emails',
        emails: [],
        error: 'Failed to search emails. Please try again.',
      };
    }
  }

  /**
   * Execute getTaskCreationContext - aggregates user context, meeting summary,
   * task suggestions, project status, and my tasks for intelligent task creation.
   */
  private async executeTaskCreationContextTool(
    userContext: UserContext,
    meetingId?: string,
  ) {
    const [
      userContextResult,
      meetingSummaryResult,
      taskSuggestionsResult,
      projectStatusResult,
      myTasksResult,
    ] = await Promise.all([
      this.gatewayMemory.getUserContext(
        userContext.userId,
        userContext.organizationId,
      ),
      meetingId
        ? this.executeMeetingSummaryTool(userContext, meetingId)
        : Promise.resolve(null),
      meetingId
        ? this.executeTaskSuggestionsTool(userContext, meetingId)
        : Promise.resolve(null),
      this.executeProjectStatusTool(userContext),
      this.executeMyTasksTool(userContext, false, 10),
    ]);

    return {
      type: 'task_creation_context',
      userContext: userContextResult,
      meetingSummary:
        meetingSummaryResult && 'meeting' in meetingSummaryResult
          ? meetingSummaryResult.meeting
          : null,
      taskSuggestions:
        taskSuggestionsResult && 'suggestions' in taskSuggestionsResult
          ? taskSuggestionsResult.suggestions
          : null,
      projectStatus:
        projectStatusResult && 'stats' in projectStatusResult
          ? projectStatusResult.stats
          : null,
      myTasks:
        myTasksResult && 'tasks' in myTasksResult ? myTasksResult.tasks : [],
    };
  }

  /**
   * Execute task suggestions tool - fetches pending suggestions from task service
   */
  private async executeTaskSuggestionsTool(
    userContext: UserContext,
    meetingId?: string,
  ) {
    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      this.logger.warn('TASK_SERVICE_URL not configured');
      return {
        type: 'task_suggestions',
        suggestions: [],
        meetingId: null,
        meetingTitle: null,
        error: 'Task service not available',
      };
    }

    try {
      // Build query params
      const params = new URLSearchParams({
        organizationId: userContext.organizationId,
        status: 'PENDING',
      });
      if (meetingId) {
        params.append('meetingId', meetingId);
      }

      const response = await fetch(`${taskServiceUrl}/suggestions?${params}`, {
        headers: {
          'Content-Type': 'application/json',
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
        },
      });

      if (!response.ok) {
        this.logger.error(`Task service error: ${response.status}`);
        return {
          type: 'task_suggestions',
          suggestions: [],
          meetingId: null,
          meetingTitle: null,
          error: 'Failed to fetch task suggestions',
        };
      }

      const suggestions = await response.json();

      // Get meeting title if meetingId provided
      let meetingTitle: string | null = null;
      if (meetingId) {
        try {
          const meeting = await this.meetingsService.findById(
            meetingId,
            userContext.organizationId,
          );
          meetingTitle = meeting.title || null;
        } catch {
          // Meeting not found, continue without title
        }
      }

      return {
        type: 'task_suggestions',
        suggestions,
        meetingId: meetingId || null,
        meetingTitle,
      };
    } catch (error) {
      this.logger.error(`Task suggestions tool error: ${error}`);
      return {
        type: 'task_suggestions',
        suggestions: [],
        meetingId: null,
        meetingTitle: null,
        error: 'Failed to fetch task suggestions',
      };
    }
  }

  /**
   * Execute project status tool - fetches task statistics from Linear
   */
  private async executeProjectStatusTool(userContext: UserContext) {
    // Check if Linear is connected first
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('project_status', 'LINEAR');
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      return {
        type: 'project_status',
        stats: null,
        error: 'Task service not available',
      };
    }

    try {
      const response = await fetch(`${taskServiceUrl}/external-tasks/stats`, {
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userContext.userId,
          'x-organization-id': userContext.organizationId,
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
        },
      });

      if (!response.ok) {
        this.logger.error(`Task service stats error: ${response.status}`);
        return {
          type: 'project_status',
          stats: null,
          error: 'Failed to fetch project status',
        };
      }

      const stats = await response.json();
      return {
        type: 'project_status',
        stats,
      };
    } catch (error) {
      this.logger.error(`Project status tool error: ${error}`);
      return {
        type: 'project_status',
        stats: null,
        error: 'Failed to fetch project status',
      };
    }
  }

  /**
   * Execute my tasks tool - fetches tasks assigned to current user
   */
  private async executeMyTasksTool(
    userContext: UserContext,
    includeCompleted: boolean,
    limit: number,
  ) {
    // Check if Linear is connected first
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('my_tasks', 'LINEAR');
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      return {
        type: 'my_tasks',
        tasks: [],
        overdue: 0,
        error: 'Task service not available',
      };
    }

    try {
      const params = new URLSearchParams({
        includeCompleted: String(includeCompleted),
        limit: String(limit),
      });

      const response = await fetch(
        `${taskServiceUrl}/external-tasks/my-tasks?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        this.logger.error(`Task service my-tasks error: ${response.status}`);
        return {
          type: 'my_tasks',
          tasks: [],
          overdue: 0,
          error: 'Failed to fetch your tasks',
        };
      }

      const data = await response.json();
      return {
        type: 'my_tasks',
        tasks: data.tasks.map((t: Record<string, unknown>) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate,
          externalKey: t.externalKey,
          externalUrl: t.externalUrl,
        })),
        overdue: data.overdue,
      };
    } catch (error) {
      this.logger.error(`My tasks tool error: ${error}`);
      return {
        type: 'my_tasks',
        tasks: [],
        overdue: 0,
        error: 'Failed to fetch your tasks',
      };
    }
  }

  /**
   * Execute recent activity tool - fetches recently updated tasks
   */
  private async executeRecentActivityTool(
    userContext: UserContext,
    hoursAgo: number,
    limit: number,
  ) {
    // Check if Linear is connected first
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('recent_activity', 'LINEAR');
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      return {
        type: 'recent_activity',
        tasks: [],
        error: 'Task service not available',
      };
    }

    try {
      const params = new URLSearchParams({
        hoursAgo: String(hoursAgo),
        limit: String(limit),
      });

      const response = await fetch(
        `${taskServiceUrl}/external-tasks/activity?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        this.logger.error(`Task service activity error: ${response.status}`);
        return {
          type: 'recent_activity',
          tasks: [],
          error: 'Failed to fetch recent activity',
        };
      }

      const data = await response.json();
      return {
        type: 'recent_activity',
        tasks: data.tasks.map((t: Record<string, unknown>) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          externalKey: t.externalKey,
          externalUrl: t.externalUrl,
          externalUpdatedAt: t.externalUpdatedAt,
        })),
        hoursAgo,
      };
    } catch (error) {
      this.logger.error(`Recent activity tool error: ${error}`);
      return {
        type: 'recent_activity',
        tasks: [],
        error: 'Failed to fetch recent activity',
      };
    }
  }

  /**
   * Execute overdue tasks tool - fetches tasks past their due date
   */
  private async executeOverdueTasksTool(
    userContext: UserContext,
    limit: number,
  ) {
    // Check if Linear is connected first
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('overdue_tasks', 'LINEAR');
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      return {
        type: 'overdue_tasks',
        tasks: [],
        total: 0,
        error: 'Task service not available',
      };
    }

    try {
      const params = new URLSearchParams({
        limit: String(limit),
      });

      const response = await fetch(
        `${taskServiceUrl}/external-tasks/overdue?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        this.logger.error(`Task service overdue error: ${response.status}`);
        return {
          type: 'overdue_tasks',
          tasks: [],
          total: 0,
          error: 'Failed to fetch overdue tasks',
        };
      }

      const data = await response.json();
      const now = new Date();

      return {
        type: 'overdue_tasks',
        tasks: data.tasks.map((t: Record<string, unknown>) => {
          const dueDate = t.dueDate ? new Date(t.dueDate as string) : null;
          const daysOverdue = dueDate
            ? Math.floor(
                (now.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24),
              )
            : null;

          return {
            id: t.id,
            title: t.title,
            status: t.status,
            priority: t.priority,
            dueDate: t.dueDate,
            daysOverdue,
            externalKey: t.externalKey,
            externalUrl: t.externalUrl,
          };
        }),
        total: data.total,
      };
    } catch (error) {
      this.logger.error(`Overdue tasks tool error: ${error}`);
      return {
        type: 'overdue_tasks',
        tasks: [],
        total: 0,
        error: 'Failed to fetch overdue tasks',
      };
    }
  }

  /**
   * Execute search tasks tool - searches/filters tasks by status and priority
   */
  private async executeSearchTasksTool(
    userContext: UserContext,
    options: { status?: string; priority?: string; limit: number },
  ) {
    // Check if Linear is connected first
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('task_search', 'LINEAR');
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      return {
        type: 'task_search',
        tasks: [],
        total: 0,
        error: 'Task service not available',
      };
    }

    try {
      const params = new URLSearchParams({
        limit: String(options.limit),
      });

      // Normalize status to uppercase (LLM might send "Done" instead of "DONE")
      if (options.status) {
        params.append('status', options.status.toUpperCase());
      }

      const response = await fetch(
        `${taskServiceUrl}/external-tasks?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        this.logger.error(`Task service search error: ${response.status}`);
        return {
          type: 'task_search',
          tasks: [],
          total: 0,
          error: 'Failed to search tasks',
        };
      }

      const data = await response.json();

      // Filter by priority in-memory if specified (endpoint doesn't support it)
      let tasks = data.tasks as Array<Record<string, unknown>>;
      if (options.priority) {
        const normalizedPriority = options.priority.toUpperCase();
        tasks = tasks.filter((t) => t.priority === normalizedPriority);
      }

      return {
        type: 'task_search',
        filters: {
          status: options.status || 'any',
          priority: options.priority || 'any',
        },
        tasks: tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate,
          externalKey: t.externalKey,
          externalUrl: t.externalUrl,
          assigneeName: t.assigneeName,
        })),
        total: tasks.length,
      };
    } catch (error) {
      this.logger.error(`Search tasks tool error: ${error}`);
      return {
        type: 'task_search',
        tasks: [],
        total: 0,
        error: 'Failed to search tasks',
      };
    }
  }

  /**
   * Resolve assignee email to external ID via team-members
   */
  private async resolveAssigneeExternalId(
    organizationId: string,
    userId: string,
    assigneeEmail: string,
  ): Promise<{ externalId: string; displayName: string } | null> {
    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;
    if (!taskServiceUrl) return null;

    try {
      const response = await fetch(
        `${taskServiceUrl}/external-tasks/team-members?providerType=LINEAR`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userId,
            'x-organization-id': organizationId,
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
          },
        },
      );
      if (!response.ok) return null;

      const data = (await response.json()) as {
        members: Array<{
          externalId: string;
          displayName: string;
          email: string | null;
        }>;
      };
      const normalized = assigneeEmail.toLowerCase().trim();
      const member = data.members?.find(
        (m) => m.email?.toLowerCase().trim() === normalized,
      );
      return member
        ? { externalId: member.externalId, displayName: member.displayName }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve task identifier (ENG-123 or internal id) to internal task id
   */
  private async resolveTaskId(
    userContext: UserContext,
    taskIdentifier: string,
  ): Promise<{ taskId: string; taskKey?: string } | null> {
    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;
    if (!taskServiceUrl) return null;

    const trimmed = taskIdentifier.trim();
    if (!trimmed) return null;

    // If it looks like internal UUID (no hyphen in typical format or CUID)
    const isLikelyInternalId =
      /^[a-z0-9]{20,}$/i.test(trimmed) || /^[0-9a-f-]{36}$/i.test(trimmed);
    if (isLikelyInternalId) {
      try {
        const res = await fetch(
          `${taskServiceUrl}/external-tasks/${encodeURIComponent(trimmed)}`,
          {
            headers: {
              'Content-Type': 'application/json',
              'x-user-id': userContext.userId,
              'x-organization-id': userContext.organizationId,
              ...(serviceKey && { 'x-internal-service-key': serviceKey }),
            },
          },
        );
        if (res.ok) {
          const data = (await res.json()) as {
            task?: { id: string; externalKey?: string };
          };
          if (data.task) {
            return { taskId: data.task.id, taskKey: data.task.externalKey };
          }
        }
      } catch {
        /* ignore */
      }
      return null;
    }

    // Likely external key (e.g. ENG-123) - search and find
    try {
      const params = new URLSearchParams({ limit: '50' });
      const res = await fetch(`${taskServiceUrl}/external-tasks?${params}`, {
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userContext.userId,
          'x-organization-id': userContext.organizationId,
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
        },
      });
      if (!res.ok) return null;

      const data = (await res.json()) as {
        tasks: Array<{ id: string; externalKey?: string }>;
      };
      const upper = trimmed.toUpperCase();
      const task = data.tasks?.find(
        (t) => t.externalKey?.toUpperCase() === upper || t.id === trimmed,
      );
      return task ? { taskId: task.id, taskKey: task.externalKey } : null;
    } catch {
      return null;
    }
  }

  private async executePrepareCreateTask(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('task_preview', 'LINEAR');
    }

    const title = String(args.title ?? '').trim();
    if (!title) {
      return { type: 'task_preview', error: 'Task title is required' };
    }

    const assigneeEmail = args.assigneeEmail as string | undefined;
    let assigneeExternalId: string | undefined;
    let assigneeName: string | undefined;
    if (assigneeEmail) {
      const resolved = await this.resolveAssigneeExternalId(
        userContext.organizationId,
        userContext.userId,
        assigneeEmail,
      );
      if (resolved) {
        assigneeExternalId = resolved.externalId;
        assigneeName = resolved.displayName;
      }
    }

    const priority = args.priority as
      | 'NONE'
      | 'LOW'
      | 'MEDIUM'
      | 'HIGH'
      | 'URGENT'
      | undefined;

    const pendingId = createId();
    const payload: PendingCreateTask['payload'] = {
      title,
      description: (args.description as string) || undefined,
      priority: priority || undefined,
      assigneeEmail,
      assigneeExternalId,
      assigneeName,
      dueDate: (args.dueDate as string) || undefined,
      projectId: (args.projectId as string) || undefined,
    };

    const pending: PendingTaskAction = {
      action: 'create',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload,
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    return {
      type: 'task_preview',
      action: 'create',
      pendingId,
      task: {
        title: payload.title,
        description: payload.description,
        priority: payload.priority,
        assigneeEmail: payload.assigneeEmail,
        assigneeName: payload.assigneeName,
        dueDate: payload.dueDate,
      },
      requiresConfirmation: true,
    };
  }

  private async executePrepareCreateCalendarEvent(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkGoogleCalendarConnection(
      userContext.userId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse(
        'calendar_event_preview',
        'GOOGLE',
      );
    }

    const title = String(args.title ?? '').trim();
    if (!title) {
      return {
        type: 'calendar_event_preview',
        error: 'Event title is required',
      };
    }

    const startTime = String(args.startTime ?? '').trim();
    const endTime = String(args.endTime ?? '').trim();
    if (!startTime || !endTime) {
      return {
        type: 'calendar_event_preview',
        error: 'Start time and end time are required',
      };
    }

    const startDate = new Date(startTime);
    const endDate = new Date(endTime);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      return {
        type: 'calendar_event_preview',
        error: 'Invalid start or end time format (use ISO 8601)',
      };
    }
    if (endDate <= startDate) {
      return {
        type: 'calendar_event_preview',
        error: 'End time must be after start time',
      };
    }

    const rawAttendees = args.attendees;
    const attendees = Array.isArray(rawAttendees)
      ? (rawAttendees as string[]).filter(
          (e): e is string => typeof e === 'string' && e.trim().length > 0,
        )
      : undefined;

    const pendingId = createId();
    const payload: PendingCreateCalendarEvent['payload'] = {
      title,
      startTime,
      endTime,
      attendees,
      description: (args.description as string) || undefined,
      location: (args.location as string) || undefined,
    };

    const pending: PendingCreateCalendarEvent = {
      action: 'create_calendar_event',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload,
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    return {
      type: 'calendar_event_preview',
      action: 'create',
      pendingId,
      event: {
        title: payload.title,
        startTime: payload.startTime,
        endTime: payload.endTime,
        attendees: payload.attendees,
        description: payload.description,
        location: payload.location,
      },
      requiresConfirmation: true,
    };
  }

  private async executePrepareUpdateCalendarEvent(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkGoogleCalendarConnection(
      userContext.userId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse(
        'calendar_event_preview',
        'GOOGLE',
      );
    }

    const eventId = String(args.eventId ?? '').trim();
    if (!eventId) {
      return {
        type: 'calendar_event_preview',
        error: 'Event ID is required',
      };
    }

    const event = await this.calendarService.getEventById(
      userContext.userId,
      eventId,
    );
    if (!event) {
      return {
        type: 'calendar_event_preview',
        error: `Event "${eventId}" not found`,
      };
    }

    const proposedChanges: Record<string, unknown> = {};
    if (args.title !== undefined) proposedChanges.title = args.title;
    if (args.startTime !== undefined)
      proposedChanges.startTime = args.startTime;
    if (args.endTime !== undefined) proposedChanges.endTime = args.endTime;
    if (args.description !== undefined)
      proposedChanges.description = args.description;
    if (args.location !== undefined) proposedChanges.location = args.location;
    if (args.attendees !== undefined)
      proposedChanges.attendees = args.attendees;

    if (Object.keys(proposedChanges).length === 0) {
      return {
        type: 'calendar_event_preview',
        error: 'No changes specified',
      };
    }

    const currentValues: Record<string, unknown> = {
      title: event.title,
      startTime: event.startTime?.toISOString?.() ?? event.startTime,
      endTime: event.endTime?.toISOString?.() ?? event.endTime,
      description: event.description ?? undefined,
      location: event.location ?? undefined,
      attendees: event.attendees ?? undefined,
    };

    const pendingId = createId();
    const pending: PendingUpdateCalendarEvent = {
      action: 'update_calendar_event',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload: {
        googleEventId: event.googleEventId,
        currentValues,
        proposedChanges,
      },
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    const merged = { ...currentValues, ...proposedChanges };
    const startTime =
      (merged.startTime as string) ??
      (event.startTime instanceof Date
        ? event.startTime.toISOString()
        : String(event.startTime));
    const endTime =
      (merged.endTime as string) ??
      (event.endTime instanceof Date
        ? event.endTime.toISOString()
        : String(event.endTime));

    return {
      type: 'calendar_event_preview',
      action: 'update',
      pendingId,
      event: {
        title: (merged.title as string) ?? event.title,
        startTime,
        endTime,
        description:
          (merged.description as string) ?? event.description ?? undefined,
        location: (merged.location as string) ?? event.location ?? undefined,
        attendees:
          (merged.attendees as string[]) ?? event.attendees ?? undefined,
      },
      currentValues,
      proposedChanges,
      requiresConfirmation: true,
    };
  }

  private async executePrepareCreateEmail(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkGmailConnection(
      userContext.userId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('email_preview', 'GMAIL');
    }

    const rawTo = args.to;
    const to = Array.isArray(rawTo)
      ? (rawTo as string[]).map((e) => String(e).trim()).filter(Boolean)
      : [];
    if (to.length === 0) {
      return {
        type: 'email_preview',
        error: 'At least one recipient (to) is required',
      };
    }

    const subject = String(args.subject ?? '').trim();
    if (!subject) {
      return {
        type: 'email_preview',
        error: 'Subject is required',
      };
    }

    const body = String(args.body ?? '').trim();
    if (!body) {
      return {
        type: 'email_preview',
        error: 'Body is required',
      };
    }

    const rawCc = args.cc;
    const cc = Array.isArray(rawCc)
      ? (rawCc as string[]).map((e) => String(e).trim()).filter(Boolean)
      : undefined;
    const rawBcc = args.bcc;
    const bcc = Array.isArray(rawBcc)
      ? (rawBcc as string[]).map((e) => String(e).trim()).filter(Boolean)
      : undefined;

    const pendingId = createId();
    const payload: PendingCreateEmail['payload'] = {
      to,
      subject,
      body,
      cc: cc?.length ? cc : undefined,
      bcc: bcc?.length ? bcc : undefined,
    };

    const pending: PendingCreateEmail = {
      action: 'create_email',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload,
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    return {
      type: 'email_preview',
      pendingId,
      email: {
        to: payload.to,
        subject: payload.subject,
        body: payload.body,
        cc: payload.cc,
        bcc: payload.bcc,
      },
      requiresConfirmation: true,
    };
  }

  private async executePrepareBulkCreateTasks(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('bulk_task_preview', 'LINEAR');
    }

    const rawTasks = args.tasks as Array<Record<string, unknown>>;
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      return {
        type: 'bulk_task_preview',
        error: 'At least one task is required',
      };
    }

    type TaskPayload = PendingBulkCreateTasks['payload']['tasks'][number];
    const tasks: TaskPayload[] = [];

    for (const t of rawTasks.slice(0, 10)) {
      const title = String(t.title ?? '').trim();
      if (!title) continue;

      const assigneeEmail = t.assigneeEmail as string | undefined;
      let assigneeExternalId: string | undefined;
      let assigneeName: string | undefined;
      if (assigneeEmail) {
        const resolved = await this.resolveAssigneeExternalId(
          userContext.organizationId,
          userContext.userId,
          assigneeEmail,
        );
        if (resolved) {
          assigneeExternalId = resolved.externalId;
          assigneeName = resolved.displayName;
        }
      }

      const priority = t.priority as
        | 'NONE'
        | 'LOW'
        | 'MEDIUM'
        | 'HIGH'
        | 'URGENT'
        | undefined;

      tasks.push({
        title,
        description: (t.description as string) || undefined,
        priority: priority || undefined,
        assigneeEmail,
        assigneeExternalId,
        assigneeName,
        dueDate: (t.dueDate as string) || undefined,
        projectId: (t.projectId as string) || undefined,
      });
    }

    if (tasks.length === 0) {
      return { type: 'bulk_task_preview', error: 'No valid tasks to create' };
    }

    const pendingId = createId();
    const pending: PendingTaskAction = {
      action: 'bulk_create',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload: { tasks },
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    return {
      type: 'bulk_task_preview',
      action: 'create',
      pendingId,
      tasks: tasks.map((t) => ({
        title: t.title,
        description: t.description,
        priority: t.priority,
        assigneeEmail: t.assigneeEmail,
        assigneeName: t.assigneeName,
        dueDate: t.dueDate,
      })),
      count: tasks.length,
      requiresConfirmation: true,
    };
  }

  private async executePrepareUpdateTask(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('task_preview', 'LINEAR');
    }

    const taskIdentifier = String(args.taskIdentifier ?? '').trim();
    if (!taskIdentifier) {
      return { type: 'task_preview', error: 'Task identifier is required' };
    }

    const resolved = await this.resolveTaskId(userContext, taskIdentifier);
    if (!resolved) {
      return {
        type: 'task_preview',
        error: `Task "${taskIdentifier}" not found`,
      };
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;
    if (!taskServiceUrl) {
      return { type: 'task_preview', error: 'Task service not available' };
    }

    const res = await fetch(
      `${taskServiceUrl}/external-tasks/${resolved.taskId}`,
      {
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userContext.userId,
          'x-organization-id': userContext.organizationId,
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
        },
      },
    );
    if (!res.ok) {
      return { type: 'task_preview', error: 'Failed to fetch task' };
    }

    const data = (await res.json()) as { task?: Record<string, unknown> };
    const current = data.task ?? {};
    const proposedChanges: Record<string, unknown> = {};
    if (args.title !== undefined) proposedChanges.title = args.title;
    if (args.description !== undefined)
      proposedChanges.description = args.description;
    if (args.priority !== undefined) proposedChanges.priority = args.priority;
    if (args.status !== undefined) proposedChanges.status = args.status;
    if (args.dueDate !== undefined) proposedChanges.dueDate = args.dueDate;

    if (Object.keys(proposedChanges).length === 0) {
      return { type: 'task_preview', error: 'No changes specified' };
    }

    const pendingId = createId();
    const pending: PendingTaskAction = {
      action: 'update',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload: {
        taskId: resolved.taskId,
        taskKey: resolved.taskKey,
        currentValues: current,
        proposedChanges,
      },
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    return {
      type: 'task_preview',
      action: 'update',
      pendingId,
      taskIdentifier: resolved.taskKey ?? resolved.taskId,
      currentValues: current,
      proposedChanges,
      requiresConfirmation: true,
    };
  }

  private async executePrepareAssignTask(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const connectionStatus = await this.checkLinearConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('task_preview', 'LINEAR');
    }

    const taskIdentifier = String(args.taskIdentifier ?? '').trim();
    const assigneeEmail = String(args.assigneeEmail ?? '').trim();
    if (!taskIdentifier || !assigneeEmail) {
      return {
        type: 'task_preview',
        error: 'Task identifier and assignee email are required',
      };
    }

    const resolved = await this.resolveTaskId(userContext, taskIdentifier);
    if (!resolved) {
      return {
        type: 'task_preview',
        error: `Task "${taskIdentifier}" not found`,
      };
    }

    const assigneeResolved = await this.resolveAssigneeExternalId(
      userContext.organizationId,
      userContext.userId,
      assigneeEmail,
    );
    if (!assigneeResolved) {
      return {
        type: 'task_preview',
        error: `Assignee "${assigneeEmail}" not found in Linear workspace`,
      };
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;
    if (!taskServiceUrl) {
      return { type: 'task_preview', error: 'Task service not available' };
    }

    const taskRes = await fetch(
      `${taskServiceUrl}/external-tasks/${resolved.taskId}`,
      {
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userContext.userId,
          'x-organization-id': userContext.organizationId,
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
        },
      },
    );
    if (!taskRes.ok) {
      return { type: 'task_preview', error: 'Failed to fetch task' };
    }

    const taskData = (await taskRes.json()) as {
      task?: { assigneeUserId?: string; assigneeName?: string };
    };
    const currentAssigneeName = taskData.task?.assigneeName ?? null;

    const pendingId = createId();
    const pending: PendingTaskAction = {
      action: 'assign',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload: {
        taskId: resolved.taskId,
        taskKey: resolved.taskKey,
        currentAssigneeName: currentAssigneeName ?? undefined,
        newAssigneeEmail: assigneeEmail,
        newAssigneeExternalId: assigneeResolved.externalId,
        newAssigneeName: assigneeResolved.displayName,
      },
    };

    if (this.redis.isAvailable()) {
      await this.redis.setJSON(
        `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
        pending,
        PENDING_ACTION_TTL_SECONDS,
      );
    }

    return {
      type: 'task_preview',
      action: 'assign',
      pendingId,
      taskIdentifier: resolved.taskKey ?? resolved.taskId,
      currentAssignee: currentAssigneeName,
      proposedAssignee: {
        name: assigneeResolved.displayName,
        email: assigneeEmail,
      },
      requiresConfirmation: true,
    };
  }

  /**
   * Public entry point for confirm-action API (desktop calls when user confirms)
   */
  async confirmAction(
    userContext: UserContext,
    pendingId: string,
    confirmed: boolean,
    modifications?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.executeConfirmAction(userContext, {
      pendingId,
      confirmed,
      modifications: modifications ?? {},
    });
  }

  private async executeConfirmAction(
    userContext: UserContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const pendingId = String(args.pendingId ?? '').trim();
    const confirmed = args.confirmed === true;
    const modifications = (args.modifications as Record<string, unknown>) ?? {};

    if (!pendingId) {
      return { type: 'task_executed', error: 'Missing pendingId' };
    }

    if (!this.redis.isAvailable()) {
      return {
        type: 'task_executed',
        error: 'Confirmation service unavailable',
      };
    }

    const pending = await this.redis.getJSON<PendingAction>(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
    );

    if (!pending) {
      return {
        type: 'task_cancelled',
        message: 'This action has expired. Please try again.',
      };
    }

    if (pending.userId !== userContext.userId) {
      return { type: 'task_cancelled', message: 'Unauthorized' };
    }

    if (pending.organizationId !== userContext.organizationId) {
      return { type: 'task_cancelled', message: 'Unauthorized' };
    }

    await this.redis.del(`${PENDING_ACTION_KEY_PREFIX}${pendingId}`);

    if (!confirmed) {
      return { type: 'task_cancelled', message: 'Action cancelled by user' };
    }

    // Calendar event creation
    if (pending.action === 'create_calendar_event') {
      const p = pending.payload;
      const title = (modifications.title as string) ?? p.title;
      const startTime = (modifications.startTime as string) ?? p.startTime;
      const endTime = (modifications.endTime as string) ?? p.endTime;
      const attendees = (modifications.attendees as string[]) ?? p.attendees;
      const description =
        (modifications.description as string) ?? p.description;
      const location = (modifications.location as string) ?? p.location;

      const created = await this.calendarService.createEvent(pending.userId, {
        title,
        startTime,
        endTime,
        attendees,
        description,
        location,
      });

      if (!created) {
        return {
          type: 'calendar_executed',
          error: 'Failed to create calendar event',
        };
      }

      return {
        type: 'calendar_executed',
        action: 'create',
        event: {
          id: created.id,
          htmlLink: created.htmlLink,
          summary: created.summary,
          start: created.start,
          end: created.end,
        },
      };
    }

    if (pending.action === 'update_calendar_event') {
      const p = pending.payload;
      const title =
        (modifications.title as string) ?? (p.proposedChanges.title as string);
      const startTime =
        (modifications.startTime as string) ??
        (p.proposedChanges.startTime as string);
      const endTime =
        (modifications.endTime as string) ??
        (p.proposedChanges.endTime as string);
      const description =
        (modifications.description as string) ??
        (p.proposedChanges.description as string);
      const location =
        (modifications.location as string) ??
        (p.proposedChanges.location as string);
      const attendees =
        (modifications.attendees as string[]) ??
        (p.proposedChanges.attendees as string[]);

      const updatePayload: Record<string, unknown> = {};
      if (title !== undefined) updatePayload.title = title;
      if (startTime !== undefined) updatePayload.startTime = startTime;
      if (endTime !== undefined) updatePayload.endTime = endTime;
      if (description !== undefined) updatePayload.description = description;
      if (location !== undefined) updatePayload.location = location;
      if (attendees !== undefined) updatePayload.attendees = attendees;

      const updated = await this.calendarService.updateEvent(
        pending.userId,
        p.googleEventId,
        updatePayload as {
          title?: string;
          startTime?: string;
          endTime?: string;
          description?: string;
          location?: string;
          attendees?: string[];
        },
      );

      if (!updated) {
        return {
          type: 'calendar_executed',
          error: 'Failed to update calendar event',
        };
      }

      return {
        type: 'calendar_executed',
        action: 'update',
        event: {
          id: updated.id,
          htmlLink: updated.htmlLink,
          summary: updated.summary,
          start: updated.start,
          end: updated.end,
        },
      };
    }

    // Email creation
    if (pending.action === 'create_email') {
      const p = pending.payload;
      const to = (modifications.to as string[]) ?? p.to;
      const subject = (modifications.subject as string) ?? p.subject;
      const body = (modifications.body as string) ?? p.body;
      const cc = (modifications.cc as string[]) ?? p.cc;
      const bcc = (modifications.bcc as string[]) ?? p.bcc;

      const sent = await this.gmailService.sendEmail(pending.userId, {
        fromEmail: userContext.userEmail,
        to,
        subject,
        body,
        cc,
        bcc,
      });

      if (!sent) {
        return {
          type: 'email_executed',
          error: 'Failed to send email',
        };
      }

      return {
        type: 'email_executed',
        action: 'send',
        messageId: sent.id,
        threadId: sent.threadId,
      };
    }

    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;
    if (!taskServiceUrl) {
      return { type: 'task_executed', error: 'Task service not available' };
    }

    const headers = {
      'Content-Type': 'application/json',
      'x-user-id': userContext.userId,
      'x-organization-id': userContext.organizationId,
      ...(serviceKey && { 'x-internal-service-key': serviceKey }),
    };

    try {
      if (pending.action === 'create') {
        const p = pending.payload;
        let title = (modifications.title as string) ?? p.title;
        const description =
          (modifications.description as string) ?? p.description;
        const priority = (modifications.priority as string) ?? p.priority;
        let assigneeExternalId =
          (modifications.assigneeExternalId as string) ?? p.assigneeExternalId;
        const assigneeEmail =
          (modifications.assigneeEmail as string) ?? p.assigneeEmail;
        if (assigneeEmail && !assigneeExternalId) {
          const resolved = await this.resolveAssigneeExternalId(
            pending.organizationId,
            pending.userId,
            assigneeEmail,
          );
          if (resolved) assigneeExternalId = resolved.externalId;
        }
        const dueDate = (modifications.dueDate as string) ?? p.dueDate;
        const projectId = (modifications.projectId as string) ?? p.projectId;

        const body = {
          providerType: 'LINEAR',
          title,
          description: description || undefined,
          priority: priority || undefined,
          assigneeExternalId: assigneeExternalId || undefined,
          dueDate: dueDate ? new Date(dueDate).toISOString() : undefined,
          projectId: projectId || undefined,
        };

        const res = await fetch(`${taskServiceUrl}/external-tasks`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });

        if (!res.ok) {
          const errText = await res.text();
          this.logger.error(`Task create error: ${res.status} ${errText}`);
          return {
            type: 'task_executed',
            error: 'Failed to create task',
          };
        }

        const data = (await res.json()) as { task?: Record<string, unknown> };
        const task = data.task;
        return {
          type: 'task_executed',
          action: 'create',
          task: task
            ? {
                id: task.id,
                key: task.externalKey,
                title: task.title,
                url: task.externalUrl,
              }
            : undefined,
        };
      }

      if (pending.action === 'bulk_create') {
        const mods = (modifications.tasks as Record<string, unknown>[]) ?? [];
        const tasksToCreate = pending.payload.tasks.map((t, idx) => {
          const m = mods[idx] as Record<string, unknown> | undefined;
          const dueDate = (m?.dueDate as string) ?? t.dueDate;
          return {
            title: (m?.title as string) ?? t.title,
            description: (m?.description as string) ?? t.description,
            priority: (m?.priority as string) ?? t.priority,
            assigneeExternalId:
              (m?.assigneeExternalId as string) ?? t.assigneeExternalId,
            dueDate: dueDate ? new Date(dueDate).toISOString() : undefined,
            projectId: (m?.projectId as string) ?? t.projectId,
          };
        });

        const res = await fetch(`${taskServiceUrl}/external-tasks/bulk`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            providerType: 'LINEAR',
            tasks: tasksToCreate,
          }),
        });

        if (!res.ok) {
          const errText = await res.text();
          this.logger.error(`Bulk task create error: ${res.status} ${errText}`);
          return {
            type: 'task_executed',
            action: 'bulk_create',
            created: 0,
            failed: pending.payload.tasks.length,
            tasks: pending.payload.tasks.map((t) => ({
              title: t.title,
              success: false,
              error: `HTTP ${res.status}`,
            })),
          };
        }

        const data = (await res.json()) as {
          tasks: Array<
            | { success: true; task?: Record<string, unknown> }
            | { success: false; error?: string }
          >;
        };
        const apiResults = data.tasks ?? [];

        const results: Array<{
          title: string;
          success: boolean;
          task?: Record<string, unknown>;
          error?: string;
        }> = apiResults.map((r, i) => {
          const t = pending.payload.tasks[i];
          const title = t?.title ?? 'Task';
          if (r.success && r.task) {
            const task = r.task;
            return {
              title,
              success: true,
              task: {
                id: task.id,
                key: task.externalKey,
                title: task.title,
                url: task.externalUrl,
              },
            };
          }
          return {
            title,
            success: false,
            error: (r as { error?: string }).error ?? 'Unknown error',
          };
        });

        const created = results.filter((r) => r.success);
        return {
          type: 'task_executed',
          action: 'bulk_create',
          created: created.length,
          failed: results.length - created.length,
          tasks: results,
        };
      }

      if (pending.action === 'update') {
        const p = pending.payload;
        const changes = { ...p.proposedChanges, ...modifications };
        const body: Record<string, unknown> = {};
        if (changes.title !== undefined) body.title = changes.title;
        if (changes.description !== undefined)
          body.description = changes.description;
        if (changes.priority !== undefined) body.priority = changes.priority;
        if (changes.status !== undefined) body.status = changes.status;
        if (changes.dueDate !== undefined) {
          body.dueDate = new Date(changes.dueDate as string).toISOString();
        }

        if (Object.keys(body).length === 0) {
          return { type: 'task_executed', error: 'No changes to apply' };
        }

        const res = await fetch(
          `${taskServiceUrl}/external-tasks/${p.taskId}`,
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify(body),
          },
        );

        if (!res.ok) {
          const errText = await res.text();
          this.logger.error(`Task update error: ${res.status} ${errText}`);
          return {
            type: 'task_executed',
            action: 'update',
            error: 'Failed to update task',
          };
        }

        const data = (await res.json()) as { task?: Record<string, unknown> };
        const task = data.task;
        return {
          type: 'task_executed',
          action: 'update',
          task: task
            ? {
                id: task.id,
                key: task.externalKey,
                title: task.title,
                url: task.externalUrl,
              }
            : undefined,
        };
      }

      if (pending.action === 'assign') {
        const p = pending.payload;
        const body = {
          assigneeExternalId:
            (modifications.assigneeExternalId as string) ??
            p.newAssigneeExternalId,
        };

        const res = await fetch(
          `${taskServiceUrl}/external-tasks/${p.taskId}`,
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify(body),
          },
        );

        if (!res.ok) {
          const errText = await res.text();
          this.logger.error(`Task assign error: ${res.status} ${errText}`);
          return {
            type: 'task_executed',
            action: 'assign',
            error: 'Failed to assign task',
          };
        }

        const data = (await res.json()) as { task?: Record<string, unknown> };
        const task = data.task;
        return {
          type: 'task_executed',
          action: 'assign',
          task: task
            ? {
                id: task.id,
                key: task.externalKey,
                title: task.title,
                url: task.externalUrl,
              }
            : undefined,
        };
      }

      return { type: 'task_cancelled', message: 'Unknown action' };
    } catch (error) {
      this.logger.error(`Confirm action error: ${error}`);
      return {
        type: 'task_executed',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Stream chat for agent clients (Slack, API, Linear Agent)
   * Uses externally-provided history instead of Redis lookup
   * Generates conversation ID for future context graph integration
   *
   * When linearContext is provided, uses Linear-specific tools and system prompt
   */
  async *streamAgentChat(
    message: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    userContext: UserContext,
    existingConversationId?: string,
    linearContext?: {
      issueId: string;
      issueIdentifier: string;
      issueTitle: string;
      issueDescription?: string;
      teamId?: string;
    },
  ): AsyncGenerator<ChatStreamEvent> {
    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    // Generate or use existing conversation ID
    const conversationId =
      existingConversationId || `conv_${crypto.randomUUID()}`;

    // Determine source and intent based on context
    const isLinearAgent = Boolean(linearContext);
    const source = isLinearAgent ? 'linear-agent' : 'agent';

    // Create Langfuse trace
    const trace = this.langfuse.createTrace({
      name: 'agent-chat',
      userId: userContext.userId,
      sessionId: conversationId,
      input: { message, historyLength: history.length, linearContext },
      metadata: {
        organizationId: userContext.organizationId,
        userName: userContext.userName,
        source,
      },
    });

    // Fetch memory-enriched context
    const memory = await this.gatewayMemory.getMemory({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      intentType: 'chat',
      query: message,
    });

    // Build system prompt with user context, memory, and optional Linear context
    let systemPrompt = this.buildSystemPrompt(
      userContext,
      memory.systemPromptAddendum || null,
    );

    // Add Linear context to system prompt if available
    if (linearContext) {
      systemPrompt = this.buildLinearAgentSystemPrompt(
        userContext,
        linearContext,
        memory.systemPromptAddendum || null,
      );
    }

    // Use provided history + new message
    const fullHistory = [
      ...history,
      { role: 'user' as const, content: message },
    ];

    this.logger.debug(
      `Agent chat from user ${userContext.userId} (${source}): ${message.substring(0, 50)}...`,
    );

    // Build tools - filter to Linear-specific tools if Linear context present
    const allTools = this.buildTools(userContext, trace);
    const tools = isLinearAgent
      ? this.getToolsForIntent('linearAgent', allTools)
      : allTools;

    try {
      const messages = [
        ...fullHistory.map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        })),
      ];

      const generation = trace?.generation({
        name: 'agent-chat-completion',
        model: DEFAULT_CHAT_MODEL,
        input: messages,
        metadata: { toolCount: Object.keys(tools).length },
      });

      const stream = this.aiService.streamChatWithTools({
        model: DEFAULT_CHAT_MODEL,
        messages,
        system: systemPrompt,
        tools,
      });

      let fullResponse = '';
      const toolCalls: ToolCallData[] = [];
      const contextSources: ContextSourceRef[] = [];
      const pendingToolArgs = new Map<string, Record<string, unknown>>();
      const startTime = Date.now();

      for await (const event of stream) {
        switch (event.type) {
          case 'tool_call':
            if (event.toolCall?.id) {
              pendingToolArgs.set(
                event.toolCall.id,
                (event.toolCall.arguments ?? {}) as Record<string, unknown>,
              );
            }
            yield {
              type: 'tool_call',
              toolCall: event.toolCall,
            };
            break;

          case 'tool_result': {
            if (!event.toolResult) break;
            const result = event.toolResult.result as Record<string, unknown>;
            const resultSummary =
              this.summarizeToolResultForOpenDecision(result);
            const openByDefault = await this.decideOpenByDefault({
              message,
              toolName: event.toolResult.name || 'unknown',
              resultSummary,
            });
            const uiResult = { ...result, openByDefault };
            toolCalls.push({
              id: event.toolResult.id,
              toolName: event.toolResult.name || 'unknown',
              arguments: pendingToolArgs.get(event.toolResult.id) ?? {},
              result,
              success: true,
            });
            pendingToolArgs.delete(event.toolResult.id);
            // Extract context sources from tool results
            this.extractContextSources(result, contextSources);
            yield {
              type: 'tool_result',
              toolResult: {
                id: event.toolResult.id,
                result: uiResult,
              },
            };
            break;
          }

          case 'chunk':
            if (event.content) {
              fullResponse += event.content;
              yield { type: 'chunk', content: event.content };
            }
            break;

          case 'error':
            generation?.end({ output: null, statusMessage: event.error });
            trace?.update({ output: { error: event.error } });
            yield { type: 'error', error: event.error };
            break;

          case 'done':
            // Fallback: if tools ran but model returned no text, yield a fallback message
            if (!fullResponse && toolCalls.length > 0) {
              // Check if all tools failed (have error in result)
              const failedTools = toolCalls.filter(
                (t) => t.result && 'error' in t.result,
              );
              const allToolsFailed = failedTools.length === toolCalls.length;

              const fallback = allToolsFailed
                ? "I'm having trouble connecting to some services right now. Please try again in a moment."
                : "I found some information but need more context. Could you be more specific about what you'd like to know?";
              fullResponse = fallback;
              yield { type: 'chunk', content: fallback };
            }

            generation?.end({
              output: fullResponse,
              metadata: { toolCalls },
            });

            trace?.update({
              output: { response: fullResponse, toolCalls },
            });

            // Save to Redis for context graph integration
            if (fullResponse) {
              const updatedHistory = [
                ...fullHistory,
                { role: 'assistant' as const, content: fullResponse },
              ];
              await this.saveConversationHistory(
                conversationId,
                updatedHistory,
              );
            }

            // Publish to context graph
            this.contextGraph
              .publishChatCompleted({
                traceId: trace?.id ?? conversationId,
                conversationId,
                userId: userContext.userId,
                organizationId: userContext.organizationId,
                model: DEFAULT_CHAT_MODEL,
                input: message,
                output: fullResponse,
                duration: Date.now() - startTime,
                toolCalls,
                contextSources,
              })
              .catch((err) =>
                this.logger.error(
                  'Failed to publish chat.completed event',
                  err,
                ),
              );

            this.langfuse.flush().catch(() => {});

            // Return conversation ID in done event for client to store
            yield { type: 'done', content: conversationId };
            break;
        }
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Agent chat streaming error: ${errorMessage}`);
      trace?.update({ output: { error: errorMessage } });
      this.langfuse.flush().catch(() => {});
      yield { type: 'error', error: 'Failed to generate response' };
    }
  }

  /**
   * Non-streaming chat for simpler use cases
   */
  async getResponse(
    input: ChatMessageInput,
    userContext: UserContext,
  ): Promise<{ message: string; conversationId: string }> {
    let fullMessage = '';
    let conversationId = input.conversationId || '';

    for await (const event of this.streamChat(input, userContext)) {
      if (event.type === 'chunk' && event.content) {
        fullMessage += event.content;
      } else if (event.type === 'done' && event.content) {
        conversationId = event.content;
      } else if (event.type === 'error') {
        throw new Error(event.error || 'Chat failed');
      }
    }

    return { message: fullMessage, conversationId };
  }

  private buildSystemPrompt(
    userContext: UserContext,
    memoryAddendum?: string | null,
  ): string {
    const now = new Date();
    const dateTimeStr = now.toLocaleString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });

    let basePrompt = CHAT_SYSTEM_PROMPT.replace(
      '{{userName}}',
      userContext.userName || 'User',
    )
      .replace('{{userEmail}}', userContext.userEmail)
      .replace(
        '{{organizationName}}',
        userContext.organizationName || 'Unknown',
      )
      .replace('{{currentDateTime}}', dateTimeStr);

    // Append memory-enriched context
    if (memoryAddendum) {
      basePrompt += `\n\nKNOWN CONTEXT (use this to skip redundant tool calls — prefer this data over fetching when it answers the question):\n${memoryAddendum}`;
    }

    return basePrompt;
  }

  /**
   * Build system prompt for Linear Agent interactions.
   * Includes issue context and focuses on Linear-specific actions.
   */
  private buildLinearAgentSystemPrompt(
    userContext: UserContext,
    linearContext: {
      issueId: string;
      issueIdentifier: string;
      issueTitle: string;
      issueDescription?: string;
      teamId?: string;
    },
    memoryAddendum?: string | null,
  ): string {
    const now = new Date();
    const dateTimeStr = now.toLocaleString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });

    let prompt = `You are Collabute, an AI product management assistant integrated into Linear.

A user has @mentioned you or delegated issue ${linearContext.issueIdentifier} to you.

## Current Issue Context
- **Issue**: ${linearContext.issueIdentifier} - ${linearContext.issueTitle}
- **Issue ID**: ${linearContext.issueId}
${linearContext.issueDescription ? `- **Description**: ${linearContext.issueDescription}` : ''}
${linearContext.teamId ? `- **Team ID**: ${linearContext.teamId}` : ''}

## User Context
- **User**: ${userContext.userName || 'User'} (${userContext.userEmail})
- **Organization**: ${userContext.organizationName || 'Unknown'}
- **Current time**: ${dateTimeStr}

## Your Capabilities
You can:
1. **Search related meetings** - Find discussions where this topic was mentioned
2. **Get meeting summaries** - Understand decisions and context from past meetings
3. **Create sub-issues** - Break down the issue into actionable tasks
4. **Update the issue** - Add context, change priority, or add comments
5. **Get issue context** - Understand parent/child issues and relationships

## Guidelines
1. **Analyze first**: Understand what the user is asking for
2. **Search for context**: Look for related meetings to provide background
3. **Take action when requested**: Create sub-issues or update issues as needed
4. **Be concise but helpful**: Provide insights, not just data
5. **Connect the dots**: Link meeting discussions to the issue at hand

## Response Format
- Use markdown for readability
- When referencing meetings, include meeting titles and dates
- When creating sub-issues, confirm what was created
- Provide actionable insights based on meeting context`;

    if (memoryAddendum) {
      prompt += `\n\n## Known Context\n${memoryAddendum}`;
    }

    return prompt;
  }

  /**
   * Extract context source references from tool results.
   * Tracks which meetings, tasks, decisions were accessed during the chat.
   */
  private extractContextSources(
    result: Record<string, unknown>,
    contextSources: ContextSourceRef[],
  ): void {
    // Track meeting IDs from various tool results
    if (result.meetingId && typeof result.meetingId === 'string') {
      if (
        !contextSources.some(
          (s) => s.type === 'meeting' && s.id === result.meetingId,
        )
      ) {
        contextSources.push({ type: 'meeting', id: result.meetingId });
      }
    }

    // Track from meetings array (search results)
    if (Array.isArray(result.meetings)) {
      for (const meeting of result.meetings) {
        if (meeting && typeof meeting === 'object' && 'id' in meeting) {
          const id = (meeting as { id: string }).id;
          if (
            !contextSources.some((s) => s.type === 'meeting' && s.id === id)
          ) {
            contextSources.push({ type: 'meeting', id });
          }
        }
      }
    }

    // Track task IDs from suggestions
    if (Array.isArray(result.suggestions)) {
      for (const suggestion of result.suggestions) {
        if (
          suggestion &&
          typeof suggestion === 'object' &&
          'id' in suggestion
        ) {
          const id = (suggestion as { id: string }).id;
          if (!contextSources.some((s) => s.type === 'task' && s.id === id)) {
            contextSources.push({ type: 'task', id });
          }
        }
      }
    }

    // Track from events array (calendar events)
    if (Array.isArray(result.events)) {
      for (const event of result.events) {
        if (event && typeof event === 'object' && 'meetingId' in event) {
          const meetingId = (event as { meetingId: string }).meetingId;
          if (
            meetingId &&
            !contextSources.some(
              (s) => s.type === 'meeting' && s.id === meetingId,
            )
          ) {
            contextSources.push({ type: 'meeting', id: meetingId });
          }
        }
      }
    }

    // Track feedback IDs from product tools
    if (result.feedbackId && typeof result.feedbackId === 'string') {
      if (
        !contextSources.some(
          (s) => s.type === 'feedback' && s.id === result.feedbackId,
        )
      ) {
        contextSources.push({ type: 'feedback', id: result.feedbackId });
      }
    }

    // Track from feedback search results
    if (Array.isArray(result.results)) {
      for (const item of result.results) {
        if (item && typeof item === 'object' && 'id' in item) {
          const id = (item as { id: string }).id;
          // Check if it's a feedback item (has sourceType)
          if ('sourceType' in item) {
            if (
              !contextSources.some((s) => s.type === 'feedback' && s.id === id)
            ) {
              contextSources.push({ type: 'feedback', id });
            }
          }
        }
      }
    }

    // Track from feedback array (feedback list)
    if (Array.isArray(result.feedback)) {
      for (const fb of result.feedback) {
        if (fb && typeof fb === 'object' && 'id' in fb) {
          const id = (fb as { id: string }).id;
          if (
            !contextSources.some((s) => s.type === 'feedback' && s.id === id)
          ) {
            contextSources.push({ type: 'feedback', id });
          }
        }
      }
    }

    // Track product insights
    if (result.insightId && typeof result.insightId === 'string') {
      if (
        !contextSources.some(
          (s) => s.type === 'insight' && s.id === result.insightId,
        )
      ) {
        contextSources.push({ type: 'insight', id: result.insightId });
      }
    }

    // Track insight from detail responses
    if (result.insight && typeof result.insight === 'object') {
      const insight = result.insight as { id?: string };
      if (
        insight.id &&
        !contextSources.some((s) => s.type === 'insight' && s.id === insight.id)
      ) {
        contextSources.push({ type: 'insight', id: insight.id });
      }
    }

    // Track build recommendations
    if (Array.isArray(result.recommendations)) {
      for (const rec of result.recommendations) {
        if (rec && typeof rec === 'object' && 'id' in rec) {
          const id = (rec as { id: string }).id;
          if (
            !contextSources.some(
              (s) => s.type === 'recommendation' && s.id === id,
            )
          ) {
            contextSources.push({ type: 'recommendation', id });
          }
        }
      }
    }
  }

  private async getConversationHistory(
    conversationId: string,
  ): Promise<ConversationMessage[]> {
    // Check if Redis is available before attempting to retrieve history
    if (!this.redis.isAvailable()) {
      this.logger.warn(
        `[ConversationHistory] Redis not available, cannot retrieve history for ${conversationId}`,
      );
      return [];
    }

    try {
      const key = `chat:history:${conversationId}`;
      const data = await this.redis.get(key);
      if (data) {
        const history = JSON.parse(data) as ConversationMessage[];
        this.logger.debug(
          `[ConversationHistory] Retrieved ${history.length} messages for ${conversationId}`,
        );
        return history;
      }
      this.logger.debug(
        `[ConversationHistory] No existing history for ${conversationId} (new conversation)`,
      );
    } catch (error) {
      this.logger.error(
        `[ConversationHistory] Failed to retrieve history for ${conversationId}: ${error}`,
      );
    }
    return [];
  }

  private toValidDate(value: unknown): Date | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string);
    return isNaN(date.getTime()) ? null : date;
  }

  /**
   * Extract text content from input (either from message field or text parts)
   */
  private extractTextFromInput(input: ChatMessageInput): string {
    // If message field is provided, use it
    if (input.message && input.message.trim()) {
      return input.message;
    }

    // Otherwise, extract from text parts
    if (input.parts) {
      const textParts = input.parts
        .filter((p): p is MessagePart & { type: 'text' } => p.type === 'text')
        .map((p) => p.text);
      return textParts.join('\n');
    }

    return '';
  }

  /**
   * Build multimodal content for AI SDK from message parts
   * Returns string for text-only messages, or array of content parts for multimodal
   */
  private buildMultimodalContent(
    input: ChatMessageInput,
  ):
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image'; image: string }
        | { type: 'file'; data: string; mediaType: string }
      > {
    // If no parts, return the message string directly
    if (!input.parts || input.parts.length === 0) {
      return input.message || '';
    }

    // Check if there are any file parts
    const hasFiles = input.parts.some((p) => p.type === 'file');

    // If no files, just return text content
    if (!hasFiles) {
      return this.extractTextFromInput(input);
    }

    // Build multimodal content array
    const contentParts: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; image: string }
      | { type: 'file'; data: string; mediaType: string }
    > = [];

    for (const part of input.parts) {
      if (part.type === 'text') {
        contentParts.push({ type: 'text', text: part.text });
      } else if (part.type === 'file') {
        // Convert file parts to AI SDK format
        // The AI SDK expects:
        // - Images: { type: 'image', image: dataUrl }
        // - Other files: { type: 'file', data: dataUrl, mediaType: string }
        if (part.mediaType.startsWith('image/')) {
          contentParts.push({ type: 'image', image: part.url });
        } else {
          contentParts.push({
            type: 'file',
            data: part.url,
            mediaType: part.mediaType,
          });
        }
      }
    }

    // If message field is also provided, prepend it as text
    if (input.message && input.message.trim()) {
      contentParts.unshift({ type: 'text', text: input.message });
    }

    return contentParts;
  }

  private async saveConversationHistory(
    conversationId: string,
    history: ConversationMessage[],
  ): Promise<void> {
    // Check if Redis is available before attempting to save history
    if (!this.redis.isAvailable()) {
      this.logger.warn(
        `[ConversationHistory] Redis not available, cannot save history for ${conversationId}`,
      );
      return;
    }

    try {
      const key = `chat:history:${conversationId}`;
      const MAX_MESSAGE_LENGTH = 4000;
      const trimmedHistory = history.slice(-20).map((msg) => ({
        ...msg,
        content:
          msg.content.length > MAX_MESSAGE_LENGTH
            ? msg.content.slice(0, MAX_MESSAGE_LENGTH) + '...'
            : msg.content,
      }));
      await this.redis.set(key, JSON.stringify(trimmedHistory), 86400);
      this.logger.debug(
        `[ConversationHistory] Saved ${trimmedHistory.length} messages for ${conversationId}`,
      );
    } catch (error) {
      this.logger.error(
        `[ConversationHistory] Failed to save history for ${conversationId}: ${error}`,
      );
    }
  }

  // ============================================================================
  // Slack Tool Execution Methods
  // ============================================================================

  /**
   * Execute Slack conversations tool - fetches messages from channel
   */
  private async executeSlackConversationsTool(
    userContext: UserContext,
    channelId: string,
    limit: number,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_conversations', 'SLACK');
    }

    try {
      const result = await this.communicationService.getConversations(
        { organizationId: userContext.organizationId },
        channelId,
        limit,
      );

      if (result.error) {
        return {
          type: 'slack_conversations',
          messages: [],
          error: result.error,
        };
      }

      return {
        type: 'slack_conversations',
        channelId,
        channelName: result.channelName,
        messages: result.messages.map((m) => ({
          text: m.text,
          author: m.userName ?? m.userId,
          timestamp: m.timestamp,
          hasThread: !!m.replyCount && m.replyCount > 0,
          replyCount: m.replyCount,
        })),
        messageCount: result.messages.length,
        hasMore: result.hasMore,
      };
    } catch (error) {
      this.logger.error(`Slack conversations tool error: ${error}`);
      return {
        type: 'slack_conversations',
        messages: [],
        error:
          'Failed to fetch Slack conversations. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack search tool - searches messages
   */
  private async executeSlackSearchTool(
    userContext: UserContext,
    query: string,
    channelId: string | undefined,
    limit: number,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_search', 'SLACK');
    }

    try {
      const result = await this.communicationService.searchMessages(
        { organizationId: userContext.organizationId },
        query,
        { channelId, limit },
      );

      if (result.error) {
        return {
          type: 'slack_search',
          query,
          messages: [],
          error: result.error,
        };
      }

      return {
        type: 'slack_search',
        query,
        messages: result.messages.map((m) => ({
          text: m.text,
          author: m.userName ?? m.userId,
          channel: m.channelName ?? m.channelId,
          timestamp: m.timestamp,
        })),
        total: result.total,
        resultCount: result.messages.length,
      };
    } catch (error) {
      this.logger.error(`Slack search tool error: ${error}`);
      return {
        type: 'slack_search',
        query,
        messages: [],
        error: 'Failed to search Slack messages. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack list channels tool
   */
  private async executeSlackListChannelsTool(
    userContext: UserContext,
    includePrivate: boolean,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_channels', 'SLACK');
    }

    try {
      const result = await this.communicationService.listChannels(
        { organizationId: userContext.organizationId },
        includePrivate,
      );

      if (result.error) {
        return {
          type: 'slack_channels',
          channels: [],
          error: result.error,
        };
      }

      return {
        type: 'slack_channels',
        channels: result.channels.map((c) => ({
          id: c.id,
          name: c.name,
          isPrivate: c.isPrivate,
        })),
        channelCount: result.channels.length,
      };
    } catch (error) {
      this.logger.error(`Slack list channels tool error: ${error}`);
      return {
        type: 'slack_channels',
        channels: [],
        error: 'Failed to list Slack channels. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack channel info tool
   */
  private async executeSlackChannelInfoTool(
    userContext: UserContext,
    channelId: string,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_channel_info', 'SLACK');
    }

    try {
      const result = await this.communicationService.getChannelInfo(
        { organizationId: userContext.organizationId },
        channelId,
      );

      if (result.error || !result.channel) {
        return {
          type: 'slack_channel_info',
          channel: null,
          error: result.error ?? 'Channel not found',
        };
      }

      return {
        type: 'slack_channel_info',
        channel: {
          id: result.channel.id,
          name: result.channel.name,
          isPrivate: result.channel.isPrivate,
          topic: result.channel.topic,
          purpose: result.channel.purpose,
          memberCount: result.channel.memberCount,
        },
      };
    } catch (error) {
      this.logger.error(`Slack channel info tool error: ${error}`);
      return {
        type: 'slack_channel_info',
        channel: null,
        error: 'Failed to get channel info. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack list users tool
   */
  private async executeSlackListUsersTool(
    userContext: UserContext,
    limit: number,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_users', 'SLACK');
    }

    try {
      const result = await this.communicationService.listUsers(
        { organizationId: userContext.organizationId },
        limit,
      );

      if (result.error) {
        return {
          type: 'slack_users',
          users: [],
          error: result.error,
        };
      }

      // Filter out bots and deleted users for cleaner response
      const activeUsers = result.users.filter((u) => !u.isBot && !u.isDeleted);

      return {
        type: 'slack_users',
        users: activeUsers.map((u) => ({
          id: u.id,
          name: u.name,
          realName: u.realName,
          email: u.email,
        })),
        userCount: activeUsers.length,
      };
    } catch (error) {
      this.logger.error(`Slack list users tool error: ${error}`);
      return {
        type: 'slack_users',
        users: [],
        error: 'Failed to list Slack users. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack user info tool
   */
  private async executeSlackUserInfoTool(
    userContext: UserContext,
    userId: string,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_user_info', 'SLACK');
    }

    try {
      const result = await this.communicationService.getUserInfo(
        { organizationId: userContext.organizationId },
        userId,
      );

      if (result.error || !result.user) {
        return {
          type: 'slack_user_info',
          user: null,
          error: result.error ?? 'User not found',
        };
      }

      return {
        type: 'slack_user_info',
        user: {
          id: result.user.id,
          name: result.user.name,
          realName: result.user.realName,
          email: result.user.email,
          isBot: result.user.isBot,
          displayName: result.user.profile?.displayName,
        },
      };
    } catch (error) {
      this.logger.error(`Slack user info tool error: ${error}`);
      return {
        type: 'slack_user_info',
        user: null,
        error: 'Failed to get user info. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack thread replies tool
   */
  private async executeSlackThreadRepliesTool(
    userContext: UserContext,
    channelId: string,
    threadTs: string,
    limit: number,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_thread_replies', 'SLACK');
    }

    try {
      const result = await this.communicationService.getThreadReplies(
        { organizationId: userContext.organizationId },
        channelId,
        threadTs,
        limit,
      );

      if (result.error) {
        return {
          type: 'slack_thread_replies',
          messages: [],
          error: result.error,
        };
      }

      return {
        type: 'slack_thread_replies',
        channelId,
        threadTs,
        messages: result.messages.map((m) => ({
          text: m.text,
          author: m.userName ?? m.userId,
          timestamp: m.timestamp,
        })),
        replyCount: result.messages.length,
      };
    } catch (error) {
      this.logger.error(`Slack thread replies tool error: ${error}`);
      return {
        type: 'slack_thread_replies',
        messages: [],
        error: 'Failed to get thread replies. Slack may not be connected.',
      };
    }
  }

  /**
   * Execute Slack send message tool
   */
  private async executeSlackSendMessageTool(
    userContext: UserContext,
    channelId: string,
    text: string,
    threadTs?: string,
  ) {
    const connectionStatus = await this.checkSlackConnection(
      userContext.organizationId,
    );
    if (!connectionStatus.isConnected) {
      return this.createNotConnectedResponse('slack_send_message', 'SLACK');
    }

    try {
      const result = await this.communicationService.sendMessage(
        { organizationId: userContext.organizationId },
        channelId,
        text,
        threadTs,
      );

      if (result.error || !result.success) {
        return {
          type: 'slack_send_message',
          success: false,
          error: result.error ?? 'Failed to send message',
        };
      }

      return {
        type: 'slack_send_message',
        success: true,
        channelId,
        messageTs: result.messageTs,
        message: 'Message sent successfully',
      };
    } catch (error) {
      this.logger.error(`Slack send message tool error: ${error}`);
      return {
        type: 'slack_send_message',
        success: false,
        error: 'Failed to send Slack message. Slack may not be connected.',
      };
    }
  }

  // ============================================================================
  // Product Manager Tool Execution Methods
  // ============================================================================

  /**
   * Execute product insights tool
   */
  private async executeProductInsightsTool(
    userContext: UserContext,
    insightType?: string,
    timeRange?: string,
  ) {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return {
        type: 'product_insights',
        error: 'Gateway not configured',
      };
    }

    try {
      const params = new URLSearchParams();
      if (insightType && insightType !== 'all') {
        params.append('type', insightType);
      }
      if (timeRange) params.append('timeRange', timeRange);

      const response = await fetch(
        `${gatewayUrl}/api/product-insights/dashboard?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        return {
          type: 'product_insights',
          error: 'Failed to fetch product insights',
        };
      }

      const data = await response.json();
      return {
        type: 'product_insights',
        dashboard: data,
      };
    } catch (error) {
      this.logger.error(`Product insights tool error: ${error}`);
      return {
        type: 'product_insights',
        error: 'Failed to fetch product insights',
      };
    }
  }

  /**
   * Execute build recommendations tool
   */
  private async executeBuildRecommendationsTool(
    userContext: UserContext,
    limit: number,
    priority?: string,
  ) {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return {
        type: 'build_recommendations',
        recommendations: [],
        error: 'Gateway not configured',
      };
    }

    try {
      const params = new URLSearchParams({
        limit: String(limit),
      });
      if (priority && priority !== 'all') {
        params.append('priority', priority);
      }

      const response = await fetch(
        `${gatewayUrl}/api/build-recommendations?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        return {
          type: 'build_recommendations',
          recommendations: [],
          error: 'Failed to fetch recommendations',
        };
      }

      const data = await response.json();
      return {
        type: 'build_recommendations',
        recommendations: data.recommendations || [],
      };
    } catch (error) {
      this.logger.error(`Build recommendations tool error: ${error}`);
      return {
        type: 'build_recommendations',
        recommendations: [],
        error: 'Failed to fetch recommendations',
      };
    }
  }

  /**
   * Execute search feedback tool
   */
  private async executeSearchFeedbackTool(
    userContext: UserContext,
    query: string,
    sourceType?: string,
    limit: number = 20,
  ) {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return {
        type: 'feedback_search',
        results: [],
        error: 'Gateway not configured',
      };
    }

    try {
      const params = new URLSearchParams({
        query,
        limit: String(limit),
      });
      if (sourceType && sourceType !== 'all') {
        params.append('sourceType', sourceType);
      }

      const response = await fetch(
        `${gatewayUrl}/api/feedback/search?${params}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        return {
          type: 'feedback_search',
          results: [],
          error: 'Failed to search feedback',
        };
      }

      const data = await response.json();
      return {
        type: 'feedback_search',
        query,
        results: data.feedback || [],
        total: data.total || 0,
      };
    } catch (error) {
      this.logger.error(`Search feedback tool error: ${error}`);
      return {
        type: 'feedback_search',
        results: [],
        error: 'Failed to search feedback',
      };
    }
  }

  /**
   * Execute get feedback tool
   */
  private async executeGetFeedbackTool(
    userContext: UserContext,
    feedbackId: string,
  ) {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return {
        type: 'feedback_detail',
        feedback: null,
        error: 'Gateway not configured',
      };
    }

    try {
      const response = await fetch(`${gatewayUrl}/api/feedback/${feedbackId}`, {
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userContext.userId,
          'x-organization-id': userContext.organizationId,
          ...(serviceKey && { 'x-internal-key': serviceKey }),
        },
      });

      if (!response.ok) {
        return {
          type: 'feedback_detail',
          feedback: null,
          error: 'Failed to fetch feedback',
        };
      }

      const feedback = await response.json();
      return {
        type: 'feedback_detail',
        feedback,
      };
    } catch (error) {
      this.logger.error(`Get feedback tool error: ${error}`);
      return {
        type: 'feedback_detail',
        feedback: null,
        error: 'Failed to fetch feedback',
      };
    }
  }

  /**
   * Execute pain point details tool
   */
  private async executePainPointTool(
    userContext: UserContext,
    insightId: string,
  ) {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return {
        type: 'pain_point_detail',
        insight: null,
        error: 'Gateway not configured',
      };
    }

    try {
      const response = await fetch(
        `${gatewayUrl}/api/product-insights/${insightId}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        return {
          type: 'pain_point_detail',
          insight: null,
          error: 'Failed to fetch pain point',
        };
      }

      const insight = await response.json();
      return {
        type: 'pain_point_detail',
        insight,
      };
    } catch (error) {
      this.logger.error(`Pain point tool error: ${error}`);
      return {
        type: 'pain_point_detail',
        insight: null,
        error: 'Failed to fetch pain point',
      };
    }
  }

  /**
   * Execute feature request details tool
   */
  private async executeFeatureRequestTool(
    userContext: UserContext,
    insightId: string,
  ) {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return {
        type: 'feature_request_detail',
        insight: null,
        error: 'Gateway not configured',
      };
    }

    try {
      const response = await fetch(
        `${gatewayUrl}/api/product-insights/${insightId}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userContext.userId,
            'x-organization-id': userContext.organizationId,
            ...(serviceKey && { 'x-internal-key': serviceKey }),
          },
        },
      );

      if (!response.ok) {
        return {
          type: 'feature_request_detail',
          insight: null,
          error: 'Failed to fetch feature request',
        };
      }

      const insight = await response.json();
      return {
        type: 'feature_request_detail',
        insight,
      };
    } catch (error) {
      this.logger.error(`Feature request tool error: ${error}`);
      return {
        type: 'feature_request_detail',
        insight: null,
        error: 'Failed to fetch feature request',
      };
    }
  }

  // ============================================================================
  // Linear Agent Tools
  // ============================================================================

  /**
   * Execute create sub-issue tool
   */
  private async executeCreateSubIssueTool(
    userContext: UserContext,
    parentIssueId: string,
    title: string,
    description?: string,
    priority?: number,
  ) {
    try {
      const result = await this.taskService.createSubIssue(
        {
          organizationId: userContext.organizationId,
          userId: userContext.userId,
        },
        { parentIssueId, title, description, priority },
      );

      if (!result.success) {
        return {
          type: 'linear_sub_issue_created',
          success: false,
          error: result.error ?? 'Failed to create sub-issue',
        };
      }

      return {
        type: 'linear_sub_issue_created',
        success: true,
        issue: result.issue,
      };
    } catch (error) {
      this.logger.error(`Create sub-issue tool error: ${error}`);
      return {
        type: 'linear_sub_issue_created',
        success: false,
        error: 'Failed to create sub-issue',
      };
    }
  }

  /**
   * Execute update issue tool
   */
  private async executeUpdateIssueTool(
    userContext: UserContext,
    issueId: string,
    title?: string,
    description?: string,
    priority?: number,
    addComment?: string,
  ) {
    try {
      const result = await this.taskService.updateIssue(
        {
          organizationId: userContext.organizationId,
          userId: userContext.userId,
        },
        { issueId, title, description, priority, addComment },
      );

      if (!result.success) {
        return {
          type: 'linear_issue_updated',
          success: false,
          error: result.error ?? 'Failed to update issue',
        };
      }

      return {
        type: 'linear_issue_updated',
        success: true,
        issue: result.issue,
      };
    } catch (error) {
      this.logger.error(`Update issue tool error: ${error}`);
      return {
        type: 'linear_issue_updated',
        success: false,
        error: 'Failed to update issue',
      };
    }
  }

  /**
   * Execute find related meetings tool
   */
  private async executeFindRelatedMeetingsTool(
    userContext: UserContext,
    query: string,
    limit: number,
  ) {
    try {
      // Search meetings using the existing search functionality
      const meetings = await this.meetingsService.search(
        userContext.organizationId,
        query,
        limit,
      );

      return {
        type: 'related_meetings',
        query,
        meetings: meetings.map((m) => ({
          id: m.id,
          title: m.title,
          date: m.startTime?.toISOString() ?? m.createdAt.toISOString(),
          participants: m.participants?.length ?? 0,
        })),
      };
    } catch (error) {
      this.logger.error(`Find related meetings tool error: ${error}`);
      return {
        type: 'related_meetings',
        query,
        meetings: [],
        error: 'Failed to search meetings',
      };
    }
  }

  /**
   * Execute get issue context tool
   */
  private async executeGetIssueContextTool(
    userContext: UserContext,
    issueId: string,
  ) {
    try {
      const result = await this.taskService.getIssueContext(
        {
          organizationId: userContext.organizationId,
          userId: userContext.userId,
        },
        issueId,
      );

      if (!result.success) {
        return {
          type: 'issue_context',
          success: false,
          error: result.error ?? 'Failed to get issue context',
        };
      }

      return {
        type: 'issue_context',
        success: true,
        issue: result.issue,
        subIssues: result.subIssues,
        parentIssue: result.parentIssue,
        relatedMeetings: result.relatedMeetings,
      };
    } catch (error) {
      this.logger.error(`Get issue context tool error: ${error}`);
      return {
        type: 'issue_context',
        success: false,
        error: 'Failed to get issue context',
      };
    }
  }

  // ============================================================================
  // Integration Connection Status Checks
  // ============================================================================

  /**
   * Check if Linear is connected for an organization.
   * Uses gateway's internal endpoint (source of truth for OAuth data).
   */
  private async checkLinearConnection(
    organizationId: string,
  ): Promise<{ isConnected: boolean; error?: string }> {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl) {
      return { isConnected: false, error: 'Gateway not configured' };
    }

    try {
      const response = await fetch(`${gatewayUrl}/internal/linear/status`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': organizationId,
          ...(serviceKey && { 'x-internal-key': serviceKey }),
        },
      });

      if (!response.ok) {
        return { isConnected: false, error: 'Failed to check Linear status' };
      }

      const body = (await response.json()) as { isConnected: boolean };
      return { isConnected: body.isConnected === true };
    } catch (error) {
      this.logger.error(`Failed to check Linear connection: ${error}`);
      return { isConnected: false, error: 'Failed to check Linear status' };
    }
  }

  /**
   * Check if Gmail/Google OAuth is connected for a user
   */
  private async checkGmailConnection(
    userId: string,
  ): Promise<{ isConnected: boolean; error?: string }> {
    try {
      // Try to get access token - if null, not connected
      const gatewayUrl = process.env.API_GATEWAY_URL;
      const internalKey = process.env.INTERNAL_SERVICE_KEY;

      if (!gatewayUrl || !internalKey) {
        return { isConnected: false, error: 'Gateway not configured' };
      }

      const response = await fetch(
        `${gatewayUrl}/api/google-oauth/access-token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-key': internalKey,
          },
          body: JSON.stringify({ userId }),
        },
      );

      if (!response.ok) {
        return { isConnected: false, error: 'Failed to check Gmail status' };
      }

      const data = (await response.json()) as {
        accessToken: string | null;
        error?: string;
      };

      if (data.error === 'not_connected' || !data.accessToken) {
        return { isConnected: false };
      }

      return { isConnected: true };
    } catch (error) {
      this.logger.error(`Failed to check Gmail connection: ${error}`);
      return { isConnected: false, error: 'Failed to check Gmail status' };
    }
  }

  /**
   * Check if Google Calendar is connected for a user
   */
  private async checkGoogleCalendarConnection(
    userId: string,
  ): Promise<{ isConnected: boolean; error?: string }> {
    try {
      const gatewayUrl = process.env.API_GATEWAY_URL;
      const internalKey = process.env.INTERNAL_SERVICE_KEY;

      if (!gatewayUrl || !internalKey) {
        return { isConnected: false, error: 'Gateway not configured' };
      }

      const response = await fetch(
        `${gatewayUrl}/api/google-oauth/access-token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-key': internalKey,
          },
          body: JSON.stringify({ userId }),
        },
      );

      if (!response.ok) {
        return {
          isConnected: false,
          error: 'Failed to check Google Calendar status',
        };
      }

      const data = (await response.json()) as {
        accessToken: string | null;
        error?: string;
      };

      if (data.error === 'not_connected' || !data.accessToken) {
        return { isConnected: false };
      }

      return { isConnected: true };
    } catch (error) {
      this.logger.error(`Failed to check Google Calendar connection: ${error}`);
      return {
        isConnected: false,
        error: 'Failed to check Google Calendar status',
      };
    }
  }

  /**
   * Check if Slack is connected for an organization
   */
  private async checkSlackConnection(
    organizationId: string,
  ): Promise<{ isConnected: boolean; error?: string }> {
    try {
      // Use the communication service to check Slack connection
      const result = await this.communicationService.getConnectionStatus({
        organizationId,
      });

      return { isConnected: result.isConnected, error: result.error };
    } catch (error) {
      this.logger.error(`Failed to check Slack connection: ${error}`);
      return { isConnected: false, error: 'Failed to check Slack status' };
    }
  }

  /**
   * Create a standard "not connected" response for tools
   */
  private createNotConnectedResponse(
    type: string,
    integrationType: 'LINEAR' | 'GOOGLE' | 'SLACK' | 'GMAIL',
  ) {
    const integrationNames: Record<string, string> = {
      LINEAR: 'Linear',
      GOOGLE: 'Google Calendar',
      SLACK: 'Slack',
      GMAIL: 'Gmail',
    };

    return {
      type,
      notConnected: true,
      integrationType,
      integrationName: integrationNames[integrationType],
      message: `You don't have ${integrationNames[integrationType]} connected yet.`,
    };
  }

  /**
   * Step 2a: Fast Response Path (Casual Messages)
   * Used when casual check returns true
   * - Uses fast model for quick response
   * - No tool calls
   * - Streams response chunks
   */
  private async *streamCasualResponse(
    input: ChatMessageInput,
    userContext: UserContext,
  ): AsyncGenerator<ChatStreamEvent> {
    const conversationId =
      input.conversationId ||
      `conv_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    // Extract text content (handles optional message field)
    const textContent = this.extractTextFromInput(input);
    if (!textContent) {
      yield { type: 'error', error: 'Message content is required' };
      return;
    }

    this.logger.log(
      `[Chat] Fast path for casual message: "${textContent.substring(0, 30)}..."`,
    );

    // Create Langfuse trace for tracking
    const trace = this.langfuse.createTrace({
      name: 'chat-casual',
      userId: userContext.userId,
      sessionId: conversationId,
      input: { message: textContent },
      metadata: {
        organizationId: userContext.organizationId,
        userName: userContext.userName,
        fastPath: true,
      },
    });

    const casualPrompt = `You are a friendly assistant. The user sent a casual greeting or acknowledgment.
Respond naturally and briefly (1-2 sentences). Be warm but not over-the-top.
User name: ${userContext.userName || 'User'}`;

    try {
      // Use fast model for casual responses to reduce latency
      // Force Groq routing for gpt-oss-120b via providerOptions
      const stream = this.aiService.streamChatText({
        model: FAST_CLASSIFY_MODEL,
        messages: [
          { role: 'system', content: casualPrompt },
          { role: 'user', content: textContent },
        ],
        providerOptions: {
          gateway: {
            only: ['groq'], // Force Groq provider for fast classification
          },
        },
      });

      let fullResponse = '';
      for await (const chunk of stream) {
        fullResponse += chunk;
        yield { type: 'chunk', content: chunk };
      }

      // Get existing history and append new messages
      const history = await this.getConversationHistory(conversationId);
      history.push({ role: 'user', content: textContent });
      history.push({ role: 'assistant', content: fullResponse });
      await this.saveConversationHistory(conversationId, history);

      // Update trace
      trace?.update({ output: { response: fullResponse, fastPath: true } });
      this.langfuse.flush().catch(() => {});

      yield { type: 'done', content: conversationId };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Casual response error: ${message}`);
      trace?.update({ output: { error: message } });
      this.langfuse.flush().catch(() => {});
      yield { type: 'error', error: 'Failed to generate response' };
    }
  }

  /**
   * Step 2: Casual Check + Intent Classification
   * Uses Fast LLM (GPT OSS 120B) to:
   * - Detect if message is casual (greetings, thanks, etc.)
   * - Classify intent (calendar, meeting, task, email, slack, insights, general)
   * - Determine maxSteps based on complexity
   * Returns: { isCasual, intent, maxSteps }
   */
  private async classifyMessage(
    message: string,
  ): Promise<{ isCasual: boolean; intent: ChatIntent; maxSteps: number }> {
    const classifyPrompt = `Analyze this user message and respond with JSON:
{
  "isCasual": true/false,
  "intent": "calendar" | "meeting" | "task" | "email" | "slack" | "insights" | "general"
}

Rules:
- isCasual: true if it's a greeting (hey, hi, hello, wassup, what's up), acknowledgment (thanks, ok, sure), or casual chat (no work-related question)
- intent: Only classify if NOT casual. Categories:
  - calendar: Schedule, meetings today, upcoming events, free time
  - meeting: Meeting notes, transcripts, summaries, what was discussed
  - task: Tasks, todos, Linear, project status, overdue, priorities
  - email: Emails, inbox, messages from someone
  - slack: Slack messages, channels, conversations
  - insights: Product feedback, user feedback, what to build, recommendations
  - general: Unclear or multiple categories

Message: "${message}"

Respond with ONLY valid JSON:`;

    try {
      const response = await this.aiService.generateChatText({
        model: FAST_CLASSIFY_MODEL,
        messages: [{ role: 'user', content: classifyPrompt }],
        providerOptions: {
          gateway: {
            only: ['groq'], // Force Groq provider for fast classification
          },
        },
      });

      // Parse JSON response - handle markdown code blocks if present
      const trimmed = response.trim();
      // Extract JSON if wrapped in markdown code blocks
      const jsonMatch =
        trimmed.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/) ||
        trimmed.match(/(\{[\s\S]*\})/);
      const jsonStr = jsonMatch ? jsonMatch[1] : trimmed;

      const parsed = JSON.parse(jsonStr) as {
        isCasual?: boolean;
        intent?: string;
      };

      const isCasual = parsed.isCasual === true;
      const intentStr = (
        parsed.intent || 'general'
      ).toLowerCase() as ChatIntent;
      const validIntents: ChatIntent[] = [
        'calendar',
        'meeting',
        'task',
        'email',
        'slack',
        'insights',
        'general',
      ];

      const intent = validIntents.includes(intentStr) ? intentStr : 'general';
      const maxSteps = intent === 'general' ? 4 : 2;

      this.logger.debug(
        `[Chat] Classification: isCasual=${isCasual}, intent=${intent}, maxSteps=${maxSteps}`,
      );

      return { isCasual, intent, maxSteps };
    } catch (error) {
      this.logger.warn(
        `Message classification failed: ${error}, falling back to general`,
      );
      // Fallback: use simple heuristic for casual detection
      const normalized = message.toLowerCase().trim();
      const isCasual =
        normalized.length < 30 &&
        /^(hey|hi|hello|yo|sup|wassup|what'?s? ?up|thanks|thank you|ok|okay|sure|cool|great|nice|awesome|bye|goodbye)/i.test(
          normalized,
        );
      return {
        isCasual,
        intent: 'general',
        maxSteps: 4,
      };
    }
  }

  private summarizeToolResultForOpenDecision(result: unknown): string {
    if (Array.isArray(result)) {
      const titles = this.extractTitles(result, 'title');
      return JSON.stringify({ type: 'array', count: result.length, titles });
    }

    if (!result || typeof result !== 'object') {
      return JSON.stringify({ type: 'none' });
    }

    const record = result as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : 'unknown';
    const summary: Record<string, unknown> = { type };

    const meetings = this.extractArray(record.meetings);
    if (meetings) {
      summary.count = meetings.length;
      summary.titles = this.extractTitles(meetings, 'title');
      return JSON.stringify(summary);
    }

    const events = this.extractArray(record.events);
    if (events) {
      summary.count = events.length;
      summary.titles = this.extractTitles(events, 'title');
      return JSON.stringify(summary);
    }

    const suggestions = this.extractArray(record.suggestions);
    if (suggestions) {
      summary.count = suggestions.length;
      summary.titles = this.extractTitles(suggestions, 'title');
      return JSON.stringify(summary);
    }

    const results = this.extractArray(record.results);
    if (results) {
      summary.count = results.length;
      summary.titles = this.extractTitles(results, 'title');
      return JSON.stringify(summary);
    }

    if (type === 'meeting_summary') {
      const meeting = record.meeting as Record<string, unknown> | undefined;
      const title =
        typeof meeting?.title === 'string' ? meeting.title : undefined;
      const brief =
        typeof meeting?.brief === 'string' ? meeting.brief : undefined;
      summary.title = title;
      summary.brief = brief ? this.firstMeaningfulLine(brief) : undefined;
      return JSON.stringify(summary);
    }

    if (type === 'calendar_events') {
      summary.notConnected = record.notConnected === true;
      return JSON.stringify(summary);
    }

    return JSON.stringify(summary);
  }

  private extractArray(value: unknown): unknown[] | null {
    return Array.isArray(value) ? value : null;
  }

  private extractTitles(items: unknown[], key: string): string[] {
    const titles: string[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const title = record[key];
      if (typeof title === 'string' && title.trim()) {
        titles.push(title.trim());
      }
      if (titles.length >= 3) break;
    }
    return titles;
  }

  private firstMeaningfulLine(text: string): string {
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return lines[0] ?? '';
  }

  private async decideOpenByDefault(params: {
    message: string;
    toolName: string;
    resultSummary: string;
  }): Promise<boolean> {
    const prompt = `You decide whether a tool result should be expanded by default in the UI.
Return JSON only: {"openByDefault": true|false}.
Rules:
- true only if the tool result is the primary/expected answer to the user's request.
- false if the assistant's text response is sufficient or the tool result is supplemental.
- If unsure, return false.

User message: "${params.message}"
Tool name: "${params.toolName}"
Result summary: ${params.resultSummary}`;

    try {
      const response = await this.aiService.generateChatText({
        model: FAST_CLASSIFY_MODEL,
        messages: [{ role: 'user', content: prompt }],
        providerOptions: {
          gateway: {
            only: ['groq'],
          },
        },
      });

      const trimmed = response.trim();
      const jsonMatch =
        trimmed.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/) ||
        trimmed.match(/(\{[\s\S]*\})/);
      const jsonStr = jsonMatch ? jsonMatch[1] : trimmed;
      const parsed = JSON.parse(jsonStr) as { openByDefault?: boolean };
      return parsed.openByDefault === true;
    } catch (error) {
      this.logger.warn(
        `openByDefault classifier failed: ${error}, defaulting to false`,
      );
      return false;
    }
  }

  /**
   * Step 3: Filter Tools by Intent Type
   * Routes to specific tool groups based on intent:
   * - calendar: 2 tools
   * - meeting: 4 tools
   * - task: 5 tools
   * - email: 1 tool
   * - slack: 8 tools
   * - insights: 6 tools
   * - general: All 26 tools
   */
  private getToolsForIntent(
    intent: ChatIntent,
    allTools: Record<string, ToolDefinition>,
  ): Record<string, ToolDefinition> {
    const toolNames = TOOL_GROUPS[intent];

    // If general or empty, return all tools
    if (!toolNames || toolNames.length === 0) {
      this.logger.log(
        `[Chat] Intent: ${intent}, using all ${Object.keys(allTools).length} tools`,
      );
      return allTools;
    }

    const filtered: Record<string, ToolDefinition> = {};
    for (const name of toolNames) {
      if (allTools[name]) {
        filtered[name] = allTools[name];
      }
    }

    this.logger.log(
      `[Chat] Intent: ${intent}, using ${Object.keys(filtered).length} tools (${toolNames.join(', ')})`,
    );
    return filtered;
  }

  /**
   * Step 3b: Tool router - choose the most relevant tools within the intent group
   */
  private async selectToolsForMessage(
    message: string,
    intent: ChatIntent,
    tools: Record<string, ToolDefinition>,
  ): Promise<Record<string, ToolDefinition>> {
    const toolNames = Object.keys(tools);
    if (toolNames.length <= 3) {
      return tools;
    }

    const maxTools = Math.min(3, toolNames.length);
    const prompt = buildToolPickerPrompt(message, intent, tools, maxTools);

    try {
      const response = await this.aiService.generateChatText({
        model: FAST_CLASSIFY_MODEL,
        messages: [{ role: 'user', content: prompt }],
        providerOptions: {
          gateway: {
            only: ['groq'], // Force Groq provider for fast classification
          },
        },
      });

      const selectedNames = parseToolPickerResponse(response, toolNames);
      if (selectedNames.length === 0) {
        this.logger.debug(
          '[Chat] Tool router returned no tools, using intent tools',
        );
        return tools;
      }

      const filtered: Record<string, ToolDefinition> = {};
      for (const name of selectedNames) {
        const tool = tools[name];
        if (tool) {
          filtered[name] = tool;
        }
      }

      this.logger.debug(
        `[Chat] Tool router selected ${Object.keys(filtered).length} tools: ${Object.keys(filtered).join(', ')}`,
      );

      return Object.keys(filtered).length > 0 ? filtered : tools;
    } catch (error) {
      this.logger.warn(`Tool router failed: ${error}, using intent tools`);
      return tools;
    }
  }

  /**
   * Cache wrapper for tool execution - implements "Check Cache" step from diagram
   * Flow: Check Cache → Execute (if miss) → Cache Results
   * This is called by each tool before execution
   */
  private async getCachedOrExecute<T>(
    cacheKey: string,
    ttlSeconds: number,
    execute: () => Promise<T>,
  ): Promise<T> {
    // Check Cache: Lookup in Redis
    if (!this.redis.isAvailable()) {
      this.logger.debug(
        `[Cache] Redis not available, executing directly: ${cacheKey}`,
      );
      return execute();
    }

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        // Cache Hit: Return cached result (skip execution)
        this.logger.debug(`[Cache] Hit: ${cacheKey}`);
        return JSON.parse(cached) as T;
      }

      // Cache Miss: Execute tool
      const result = await execute();

      // Cache Results: Store in Redis with TTL
      await this.redis.set(cacheKey, JSON.stringify(result), ttlSeconds);
      this.logger.debug(
        `[Cache] Miss, cached: ${cacheKey} (TTL: ${ttlSeconds}s)`,
      );
      return result;
    } catch (error) {
      this.logger.warn(
        `[Cache] Error for ${cacheKey}: ${error}, executing directly`,
      );
      return execute();
    }
  }
}
