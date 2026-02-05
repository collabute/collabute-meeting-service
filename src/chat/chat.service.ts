import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { VercelAiService, LangfuseService, type ToolDefinition } from '../ai';
import { CalendarSyncService } from '../calendar';
import { GmailService } from '../gmail';
import { MeetingsService } from '../meetings';
import { RedisService } from '../redis';
import { CommunicationServiceClient, GatewayMemoryClient } from '../common';
import { DEFAULT_CHAT_MODEL } from '../common/constants';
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
} from './chat.types';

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
  ) {}

  /**
   * Stream chat response with AI-driven tool calling
   * The AI decides when to use tools based on the user's message
   */
  async *streamChat(
    input: ChatMessageInput,
    userContext: UserContext,
  ): AsyncGenerator<ChatStreamEvent> {
    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    const conversationId =
      input.conversationId ||
      `conv_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    // Create Langfuse trace for this conversation
    const trace = this.langfuse.createTrace({
      name: 'chat',
      userId: userContext.userId,
      sessionId: conversationId,
      input: { message: input.message },
      metadata: {
        organizationId: userContext.organizationId,
        userName: userContext.userName,
      },
    });

    // Get conversation history
    const history = await this.getConversationHistory(conversationId);

    // Fetch memory-enriched context (non-blocking, falls back gracefully)
    const memory = await this.gatewayMemory.getMemory({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      intentType: 'chat',
      query: input.message,
    });

    // Build system prompt with user context and memory
    const systemPrompt = this.buildSystemPrompt(
      userContext,
      memory.systemPromptAddendum || null,
    );

    // Extract text content from message or parts
    const textContent = this.extractTextFromInput(input);

    // Build multimodal content if file parts are present
    const userMessageContent = this.buildMultimodalContent(input);

    // Add user message to history (text only for history storage)
    history.push({ role: 'user', content: textContent });

    this.logger.debug(
      `Chat request from user ${userContext.userId}: ${textContent.substring(0, 50)}...`,
    );

    // Define tools that the AI can use
    const tools = this.buildTools(userContext, trace);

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

      // Create generation span for the LLM call
      const generation = trace?.generation({
        name: 'chat-completion',
        model: DEFAULT_CHAT_MODEL,
        input: messages,
        metadata: { toolCount: Object.keys(tools).length },
      });

      // Use the new streamChatWithTools method - AI decides when to call tools
      const stream = this.aiService.streamChatWithTools({
        model: DEFAULT_CHAT_MODEL,
        messages,
        tools,
        maxSteps: 4,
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

          case 'tool_result':
            if (!event.toolResult) break;
            toolCalls.push({
              id: event.toolResult.id,
              toolName: event.toolResult.name || 'unknown',
              arguments: pendingToolArgs.get(event.toolResult.id) ?? {},
              result: event.toolResult.result as Record<string, unknown>,
              success: true,
            });
            pendingToolArgs.delete(event.toolResult.id);
            // Extract context sources from tool results
            this.extractContextSources(
              event.toolResult.result as Record<string, unknown>,
              contextSources,
            );
            yield {
              type: 'tool_result',
              toolResult: {
                id: event.toolResult.id,
                result: event.toolResult.result,
              },
            };
            break;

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
              const fallback =
                "I found some results but couldn't put together a response. Could you rephrase your question?";
              fullResponse = fallback;
              yield { type: 'chunk', content: fallback };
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
   * Build tools for AI to use
   */
  private buildTools(
    userContext: UserContext,
    trace?: ReturnType<LangfuseService['createTrace']>,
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
          'Get upcoming calendar events. Returns titles, times, attendees, links.',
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
            return this.executeCalendarTool(userContext, hoursAhead);
          },
        ),
      },

      getCalendarEventsForDate: {
        description:
          'Get calendar events for a specific date (today, yesterday, any date).',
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
            return this.executeCalendarDateTool(userContext, date);
          },
        ),
      },

      getRecentMeetings: {
        description:
          'Get recent Collabute-recorded meetings. Returns titles, dates, participants.',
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
          return this.executeMeetingsTool(userContext, limit);
        }),
      },

      getMeetingSummary: {
        description:
          'Get detailed summary of a specific meeting. Returns topics, decisions, action items.',
        inputSchema: z.object({
          meetingId: z
            .string()
            .optional()
            .describe('Meeting ID to fetch. Omit to get most recent meeting.'),
        }),
        execute: wrapWithSpan('getMeetingSummary', async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          return this.executeMeetingSummaryTool(userContext, meetingId);
        }),
      },

      searchMeetings: {
        description:
          'Search recorded meetings by keyword. Returns matching meetings with IDs.',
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
          'Search Gmail inbox. Supports Gmail query syntax (from:, subject:, newer_than:, etc) or plain keywords.',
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
          return this.executeGmailTool(userContext, query, maxResults);
        }),
      },

      getTaskSuggestions: {
        description:
          'Get AI-suggested action items extracted from meeting transcripts.',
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
          'Get project health metrics from Linear: task counts by status and priority.',
        inputSchema: z.object({}),
        execute: wrapWithSpan('getProjectStatus', async () => {
          return this.executeProjectStatusTool(userContext);
        }),
      },

      getMyTasks: {
        description: 'Get tasks assigned to the current user from Linear.',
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
          return this.executeMyTasksTool(userContext, includeCompleted, limit);
        }),
      },

      getRecentActivity: {
        description:
          'Get recently updated tasks from Linear. Shows what changed recently.',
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
          'Get overdue tasks from Linear — past due date, not yet completed.',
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
          return this.executeOverdueTasksTool(userContext, limit);
        }),
      },

      searchTasks: {
        description:
          'Search and filter tasks from Linear by status and/or priority.',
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
      // Slack Tools
      // ========================================================================

      getSlackConversations: {
        description: 'Get recent messages from a Slack channel or DM.',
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
        description: 'Search Slack messages across the workspace by keyword.',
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
          'List Slack channels the user has access to. Returns names and IDs.',
        inputSchema: z.object({
          includePrivate: z
            .boolean()
            .default(true)
            .describe('Include private channels'),
        }),
        execute: wrapWithSpan('listSlackChannels', async (args: unknown) => {
          const { includePrivate } = args as { includePrivate: boolean };
          return this.executeSlackListChannelsTool(userContext, includePrivate);
        }),
      },

      getSlackChannelInfo: {
        description:
          'Get details about a Slack channel: topic, purpose, member count.',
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
          'List Slack workspace members with names, emails, and IDs.',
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
        description: 'Get details about a specific Slack user.',
        inputSchema: z.object({
          userId: z.string().describe('Slack user ID (e.g., U01234567)'),
        }),
        execute: wrapWithSpan('getSlackUserInfo', async (args: unknown) => {
          const { userId } = args as { userId: string };
          return this.executeSlackUserInfoTool(userContext, userId);
        }),
      },

      getSlackThreadReplies: {
        description: 'Get replies in a Slack thread.',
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
          'Send a message to a Slack channel or DM. Only use when user explicitly asks to send a message.',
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
          'Get product insights dashboard: pain points, feature requests, trends, and user sentiment.',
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
          return this.executeProductInsightsTool(
            userContext,
            insightType,
            timeRange,
          );
        }),
      },

      getBuildRecommendations: {
        description:
          'Get AI-generated recommendations for what to build next, ranked by demand, impact, and effort.',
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
          'Search user feedback, interviews, and support conversations by keyword or theme.',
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
          'Get detailed information about a specific feedback item including extracted insights.',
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
          'Get detailed information about a specific pain point including frequency, trends, and related feedback.',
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
          'Get detailed information about a feature request including demand signals, user quotes, and related feedback.',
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
   * Stream chat for agent clients (Slack, API)
   * Uses externally-provided history instead of Redis lookup
   * Generates conversation ID for future context graph integration
   */
  async *streamAgentChat(
    message: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    userContext: UserContext,
    existingConversationId?: string,
  ): AsyncGenerator<ChatStreamEvent> {
    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    // Generate or use existing conversation ID
    const conversationId =
      existingConversationId || `conv_${crypto.randomUUID()}`;

    // Create Langfuse trace
    const trace = this.langfuse.createTrace({
      name: 'agent-chat',
      userId: userContext.userId,
      sessionId: conversationId,
      input: { message, historyLength: history.length },
      metadata: {
        organizationId: userContext.organizationId,
        userName: userContext.userName,
        source: 'agent',
      },
    });

    // Fetch memory-enriched context
    const memory = await this.gatewayMemory.getMemory({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      intentType: 'chat',
      query: message,
    });

    // Build system prompt with user context and memory
    const systemPrompt = this.buildSystemPrompt(
      userContext,
      memory.systemPromptAddendum || null,
    );

    // Use provided history + new message
    const fullHistory = [
      ...history,
      { role: 'user' as const, content: message },
    ];

    this.logger.debug(
      `Agent chat from user ${userContext.userId}: ${message.substring(0, 50)}...`,
    );

    // Build tools
    const tools = this.buildTools(userContext, trace);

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

          case 'tool_result':
            if (!event.toolResult) break;
            toolCalls.push({
              id: event.toolResult.id,
              toolName: event.toolResult.name || 'unknown',
              arguments: pendingToolArgs.get(event.toolResult.id) ?? {},
              result: event.toolResult.result as Record<string, unknown>,
              success: true,
            });
            pendingToolArgs.delete(event.toolResult.id);
            // Extract context sources from tool results
            this.extractContextSources(
              event.toolResult.result as Record<string, unknown>,
              contextSources,
            );
            yield {
              type: 'tool_result',
              toolResult: {
                id: event.toolResult.id,
                result: event.toolResult.result,
              },
            };
            break;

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
              const fallback =
                "I found some results but couldn't put together a response. Could you rephrase your question?";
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
    try {
      const key = `chat:history:${conversationId}`;
      const data = await this.redis.get(key);
      if (data) {
        return JSON.parse(data) as ConversationMessage[];
      }
    } catch (error) {
      this.logger.warn(`Failed to get conversation history: ${error}`);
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
    } catch (error) {
      this.logger.warn(`Failed to save conversation history: ${error}`);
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
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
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
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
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
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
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
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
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
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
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
            ...(serviceKey && { 'x-internal-service-key': serviceKey }),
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
  // Integration Connection Status Checks
  // ============================================================================

  /**
   * Check if Linear is connected for an organization
   */
  private async checkLinearConnection(
    organizationId: string,
  ): Promise<{ isConnected: boolean; error?: string }> {
    const taskServiceUrl = process.env.TASK_SERVICE_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!taskServiceUrl) {
      return { isConnected: false, error: 'Task service not available' };
    }

    try {
      const response = await fetch(`${taskServiceUrl}/linear/status`, {
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': organizationId,
          ...(serviceKey && { 'x-internal-service-key': serviceKey }),
        },
      });

      if (!response.ok) {
        return { isConnected: false, error: 'Failed to check Linear status' };
      }

      const status = (await response.json()) as { isConnected: boolean };
      return { isConnected: status.isConnected };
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
}
