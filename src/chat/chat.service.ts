import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { VercelAiService, LangfuseService, type ToolDefinition } from '../ai';
import { CalendarSyncService } from '../calendar';
import { GmailService } from '../gmail';
import { MeetingsService } from '../meetings';
import { RedisService } from '../redis';
import {
  CHAT_SYSTEM_PROMPT,
  type ChatMessageInput,
  type ChatStreamEvent,
  type UserContext,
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

    // Build system prompt with user context
    const systemPrompt = this.buildSystemPrompt(userContext);

    // Add user message to history
    history.push({ role: 'user', content: input.message });

    this.logger.debug(
      `Chat request from user ${userContext.userId}: ${input.message.substring(0, 50)}...`,
    );

    // Define tools that the AI can use
    const tools = this.buildTools(userContext, trace);

    try {
      const messages = [
        { role: 'system' as const, content: systemPrompt },
        ...history.map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        })),
      ];

      // Create generation span for the LLM call
      const generation = trace?.generation({
        name: 'chat-completion',
        model: 'groq/gpt-oss-120b',
        input: messages,
        metadata: { toolCount: Object.keys(tools).length },
      });

      // Use the new streamChatWithTools method - AI decides when to call tools
      const stream = this.aiService.streamChatWithTools({
        model: 'groq/gpt-oss-120b',
        messages,
        tools,
        maxSteps: 3,
        temperature: 0.7,
      });

      let fullResponse = '';
      const toolCalls: Array<{ name: string; args: unknown; result: unknown }> = [];

      for await (const event of stream) {
        switch (event.type) {
          case 'tool_call':
            yield {
              type: 'tool_call',
              toolCall: event.toolCall,
            };
            break;

          case 'tool_result':
            toolCalls.push({
              name: event.toolResult!.name || 'unknown',
              args: {},
              result: event.toolResult!.result,
            });
            yield {
              type: 'tool_result',
              toolResult: {
                id: event.toolResult!.id,
                result: event.toolResult!.result,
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
          'Fetches upcoming events from user\'s Google Calendar. Returns event titles, times, attendees, and meeting links. Use for any query about future schedule, availability, or calendar state.',
        parameters: z.object({
          hoursAhead: z
            .number()
            .min(1)
            .max(168)
            .default(48)
            .describe('Time window in hours to fetch events for'),
        }),
        execute: wrapWithSpan('getUpcomingCalendarEvents', async (args: unknown) => {
          const { hoursAhead } = args as { hoursAhead: number };
          return this.executeCalendarTool(userContext, hoursAhead);
        }),
      },

      getCalendarEventsForDate: {
        description:
          'Fetches calendar events for a specific date or today. Returns past and future events for that day. Use for "did I have a meeting", "what meetings today/yesterday", or any date-specific query.',
        parameters: z.object({
          date: z
            .string()
            .optional()
            .describe('ISO date (YYYY-MM-DD). Defaults to today.'),
        }),
        execute: wrapWithSpan('getCalendarEventsForDate', async (args: unknown) => {
          const { date } = args as { date?: string };
          return this.executeCalendarDateTool(userContext, date);
        }),
      },

      getRecentMeetings: {
        description:
          'Retrieves recorded meetings from Collabute with transcription status. Returns meeting titles, dates, participant counts, and whether transcript/summary exists. Use for queries about past recorded meetings or meeting history.',
        parameters: z.object({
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
          'Fetches detailed summary and transcript brief of a specific recorded meeting. Returns topics discussed, decisions, action items. Use when user needs content/details from a specific meeting.',
        parameters: z.object({
          meetingId: z
            .string()
            .optional()
            .describe(
              'Meeting ID to fetch. Omit to get most recent meeting.',
            ),
        }),
        execute: wrapWithSpan('getMeetingSummary', async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          return this.executeMeetingSummaryTool(userContext, meetingId);
        }),
      },

      searchEmails: {
        description:
          'Searches user\'s Gmail inbox. Returns email subjects, senders, dates, and snippets. Use for queries about emails, correspondence, or finding specific messages.',
        parameters: z.object({
          query: z
            .string()
            .describe(
              'Gmail search query. Supports: from:, to:, subject:, has:attachment, newer_than:, older_than:, or plain text search.',
            ),
          maxResults: z
            .number()
            .min(1)
            .max(20)
            .default(10)
            .describe('Maximum emails to return'),
        }),
        execute: wrapWithSpan('searchEmails', async (args: unknown) => {
          const { query, maxResults } = args as { query: string; maxResults: number };
          return this.executeGmailTool(userContext, query, maxResults);
        }),
      },

      getTaskSuggestions: {
        description:
          'Fetches AI-generated task suggestions/action items from meetings. Returns suggested tasks with title, description, priority, due date, and confidence score. Use for queries about action items, todos, tasks from meetings, or things to follow up on.',
        parameters: z.object({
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
          'Returns project health metrics from Linear: total task count, breakdown by status (backlog/todo/in_progress/in_review/done), breakdown by priority, and count of overdue tasks.',
        parameters: z.object({}),
        execute: wrapWithSpan('getProjectStatus', async () => {
          return this.executeProjectStatusTool(userContext);
        }),
      },

      getMyTasks: {
        description:
          'Returns tasks assigned to the current user from Linear with title, status, priority, due date, and external URL.',
        parameters: z.object({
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
          const { includeCompleted, limit } = args as { includeCompleted: boolean; limit: number };
          return this.executeMyTasksTool(userContext, includeCompleted, limit);
        }),
      },

      getRecentActivity: {
        description:
          'Returns tasks from Linear that were updated within a time window, showing recent changes and activity across the project.',
        parameters: z.object({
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
          const { hoursAgo, limit } = args as { hoursAgo: number; limit: number };
          return this.executeRecentActivityTool(userContext, hoursAgo, limit);
        }),
      },

      getOverdueTasks: {
        description:
          'Returns tasks from Linear that are past their due date and not yet completed. Shows title, status, priority, due date, and how overdue each task is.',
        parameters: z.object({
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
          'Searches and filters tasks from Linear by status and/or priority. Use this when user asks for tasks in a specific state like "to do", "in progress", "backlog", "done", "high priority tasks", etc.',
        parameters: z.object({
          status: z
            .enum(['BACKLOG', 'TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'CANCELLED'])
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
          return this.executeSearchTasksTool(userContext, { status, priority, limit });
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
    const validHours = typeof hoursAhead === 'number' && !isNaN(hoursAhead) && hoursAhead > 0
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
        const notConnectedErrors = ['No valid access token', 'not_installed', 'not_connected'];
        const isNotConnected = notConnectedErrors.some(e => syncError!.includes(e));
        
        if (isNotConnected) {
          this.logger.debug('Calendar not connected, returning early');
          return {
            type: 'calendar_events',
            events: [],
            notConnected: true,
            error: 'Google Calendar is not connected. Please connect your calendar in Settings > Integrations.',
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

      // Helper to safely parse and validate dates
      const toValidDate = (value: unknown): Date | null => {
        if (!value) return null;
        const date = value instanceof Date ? value : new Date(value as string);
        return isNaN(date.getTime()) ? null : date;
      };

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
          error: 'Invalid date format. Use YYYY-MM-DD or relative terms (today, tomorrow, yesterday).',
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
          createdAt: safeISOString(meeting.createdAt) || new Date().toISOString(),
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
   * Execute Gmail tool - searches emails
   */
  private async executeGmailTool(
    userContext: UserContext,
    query: string,
    maxResults: number,
  ) {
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
        error: 'Gmail not connected. Connect in Settings > Integrations.',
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
      const response = await fetch(
        `${taskServiceUrl}/external-tasks/stats`,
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
            ? Math.floor((now.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24))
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

  private buildSystemPrompt(userContext: UserContext): string {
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

    return CHAT_SYSTEM_PROMPT.replace(
      '{{userName}}',
      userContext.userName || 'User',
    )
      .replace('{{userEmail}}', userContext.userEmail)
      .replace('{{organizationName}}', userContext.organizationName || 'Unknown')
      .replace('{{currentDateTime}}', dateTimeStr);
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

  private async saveConversationHistory(
    conversationId: string,
    history: ConversationMessage[],
  ): Promise<void> {
    try {
      const key = `chat:history:${conversationId}`;
      const trimmedHistory = history.slice(-20);
      await this.redis.set(key, JSON.stringify(trimmedHistory), 86400);
    } catch (error) {
      this.logger.warn(`Failed to save conversation history: ${error}`);
    }
  }
}
