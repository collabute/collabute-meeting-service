import { Injectable, Logger } from '@nestjs/common';
import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';

export interface HeadlessAgentRunInput {
  userContext: UserContext;
  message: string;
  conversationId?: string;
  meetingId?: string | null;
  /** The schedule delivers to the inbox (delivery.inbox); off means Flow can't message it either. */
  inboxDelivery?: boolean;
}

export interface HeadlessAgentRunResult {
  message: string;
  conversationId: string;
  toolLog: Array<{ type: string; content?: string; error?: string }>;
}

/**
 * Thin headless wrapper over ChatService for scheduled automation runs.
 * Reuses the same tools/routing as interactive chat without SSE streaming.
 */
@Injectable()
export class ScheduleAgentRunner {
  private readonly logger = new Logger(ScheduleAgentRunner.name);

  constructor(private readonly chatService: ChatService) {}

  async run(input: HeadlessAgentRunInput): Promise<HeadlessAgentRunResult> {
    const conversationId =
      input.conversationId ??
      `schedule_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    this.logger.log(
      `Headless schedule agent start conversation=${conversationId} user=${input.userContext.userId}`,
    );

    const toolLog: HeadlessAgentRunResult['toolLog'] = [];
    let fullMessage = '';
    let resolvedConversationId = conversationId;

    for await (const event of this.chatService.streamChat(
      {
        message: input.message,
        conversationId,
        meetingId: input.meetingId ?? undefined,
      },
      input.userContext,
      // Nobody is watching a scheduled run: it only reads what Flow remembers.
      // Its answer is the delivered result.
      { unattended: true, scheduledRun: { inboxDelivery: input.inboxDelivery !== false } },
    )) {
      if (event.type === 'chunk' && event.content) {
        fullMessage += event.content;
      } else if (event.type === 'done' && event.content) {
        resolvedConversationId = event.content;
      } else if (event.type === 'error') {
        toolLog.push({ type: 'error', error: event.error || 'Chat failed' });
        throw new Error(event.error || 'Schedule agent run failed');
      } else if (event.type === 'tool_result' || event.type === 'tool_call') {
        toolLog.push({
          type: event.type,
          content: typeof event.content === 'string' ? event.content : JSON.stringify(event),
        });
      }
    }

    return {
      message: fullMessage,
      conversationId: resolvedConversationId,
      toolLog,
    };
  }
}
