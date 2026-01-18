import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { VercelAiService, type ToolDefinition } from '../ai';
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
    const tools = this.buildTools(userContext);

    try {
      const messages = [
        { role: 'system' as const, content: systemPrompt },
        ...history.map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        })),
      ];

      // Use the new streamChatWithTools method - AI decides when to call tools
      const stream = this.aiService.streamChatWithTools({
        model: 'groq/gpt-oss-120b',
        messages,
        tools,
        maxSteps: 3,
        temperature: 0.7,
      });

      let fullResponse = '';

      for await (const event of stream) {
        switch (event.type) {
          case 'tool_call':
            yield {
              type: 'tool_call',
              toolCall: event.toolCall,
            };
            break;

          case 'tool_result':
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
            yield { type: 'error', error: event.error };
            break;

          case 'done':
            // Save conversation history
            if (fullResponse) {
              history.push({ role: 'assistant', content: fullResponse });
              await this.saveConversationHistory(conversationId, history);
            }
            yield { type: 'done', content: conversationId };
            break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Chat streaming error: ${message}`);
      yield { type: 'error', error: 'Failed to generate response' };
    }
  }

  /**
   * Build tools for AI to use
   */
  private buildTools(
    userContext: UserContext,
  ): Record<string, ToolDefinition> {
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
        execute: async (args: unknown) => {
          const { hoursAhead } = args as { hoursAhead: number };
          return this.executeCalendarTool(userContext, hoursAhead);
        },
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
        execute: async (args: unknown) => {
          const { date } = args as { date?: string };
          return this.executeCalendarDateTool(userContext, date);
        },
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
        execute: async (args: unknown) => {
          const { limit } = args as { limit: number };
          return this.executeMeetingsTool(userContext, limit);
        },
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
        execute: async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          return this.executeMeetingSummaryTool(userContext, meetingId);
        },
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
        execute: async (args: unknown) => {
          const { query, maxResults } = args as { query: string; maxResults: number };
          return this.executeGmailTool(userContext, query, maxResults);
        },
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
        execute: async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          return this.executeTaskSuggestionsTool(userContext, meetingId);
        },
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
