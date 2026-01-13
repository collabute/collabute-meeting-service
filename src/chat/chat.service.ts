import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { VercelAiService, type ToolDefinition } from '../ai';
import { CalendarSyncService } from '../calendar';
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
        model: 'vertex/gemini-2.5-flash',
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
          'Get upcoming calendar events for the user. Use this when the user asks about their schedule, upcoming meetings, what they have today/tomorrow, or any calendar-related questions.',
        parameters: z.object({
          hoursAhead: z
            .number()
            .min(1)
            .max(168)
            .default(48)
            .describe('How many hours ahead to look for events (default 48)'),
        }),
        execute: async (args: unknown) => {
          const { hoursAhead } = args as { hoursAhead: number };
          return this.executeCalendarTool(userContext, hoursAhead);
        },
      },

      getRecentMeetings: {
        description:
          'Get a list of recent recorded meetings. Use this when the user asks about their past meetings, meeting history, or wants to see what meetings they have recorded.',
        parameters: z.object({
          limit: z
            .number()
            .min(1)
            .max(10)
            .default(5)
            .describe('Maximum number of meetings to return'),
        }),
        execute: async (args: unknown) => {
          const { limit } = args as { limit: number };
          return this.executeMeetingsTool(userContext, limit);
        },
      },

      getMeetingSummary: {
        description:
          'Get the summary and details of a specific meeting or the most recent meeting. Use this when the user asks what happened in a meeting, wants a recap, or asks to summarize a meeting.',
        parameters: z.object({
          meetingId: z
            .string()
            .optional()
            .describe(
              'The ID of the meeting to get summary for. If not provided, gets the most recent meeting.',
            ),
        }),
        execute: async (args: unknown) => {
          const { meetingId } = args as { meetingId?: string };
          return this.executeMeetingSummaryTool(userContext, meetingId);
        },
      },
    };
  }

  /**
   * Execute calendar tool - fetches upcoming events
   */
  private async executeCalendarTool(
    userContext: UserContext,
    hoursAhead: number,
  ) {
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

      const events = await this.calendarService.getUpcomingEvents(
        userContext.userId,
        hoursAhead * 60,
      );

      // Safely serialize dates with validation
      const serializedEvents = events
        .filter((e) => {
          const isValidStart = e.startTime instanceof Date && !isNaN(e.startTime.getTime());
          const isValidEnd = e.endTime instanceof Date && !isNaN(e.endTime.getTime());
          if (!isValidStart || !isValidEnd) {
            this.logger.warn(`Skipping event ${e.id} with invalid date`);
            return false;
          }
          return true;
        })
        .map((e) => ({
          id: e.id,
          title: e.title,
          startTime: e.startTime.toISOString(),
          endTime: e.endTime.toISOString(),
          meetingUrl: e.meetingUrl || null,
          attendeeCount: e.attendees?.length || 0,
        }));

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
