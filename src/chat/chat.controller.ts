import {
  BadRequestException,
  Body,
  Controller,
  Logger,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser, type RequestUser, InternalAuthGuard } from '../common';
import { ChatService } from './chat.service';
import {
  ChatMessageSchema,
  AgentStreamRequestSchema,
  type ChatMessageInput,
  type AgentStreamRequest,
  type MessagePart,
} from './chat.types';

const ConfirmActionSchema = z.object({
  pendingId: z.string().min(1),
  confirmed: z.boolean(),
  modifications: z.record(z.string(), z.unknown()).optional(),
});

@Controller('chat')
@UseGuards(InternalAuthGuard)
export class ChatController {
  private readonly logger = new Logger(ChatController.name);

  constructor(private readonly chatService: ChatService) {}

  /**
   * Stream chat response via Server-Sent Events
   * POST /api/chat/stream
   * Supports both legacy format (message string) and new format (parts array with files)
   */
  @Post('stream')
  async streamChat(
    @CurrentUser() user: RequestUser,
    @Body() input: ChatMessageInput,
    @Res() res: Response,
  ): Promise<void> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    // Validate input
    const validated = ChatMessageSchema.parse(input);

    // Log request with file count if multimodal
    const fileParts =
      validated.parts?.filter(
        (p): p is MessagePart & { type: 'file' } => p.type === 'file',
      ) || [];
    this.logger.log(
      `Chat stream request from user ${user.id}${fileParts.length > 0 ? ` with ${fileParts.length} file(s)` : ''}`,
    );

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    try {
      const userContext = {
        userId: user.id,
        userName: user.name ?? null,
        userEmail: user.email ?? 'unknown@example.com',
        organizationId: user.organizationId,
        organizationName: user.organizationName ?? null,
      };

      const generator = this.chatService.streamChat(validated, userContext);

      for await (const event of generator) {
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        if (event.type === 'error' || event.type === 'done') {
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Chat stream error: ${message}`);
      res.write(
        `data: ${JSON.stringify({ type: 'error', error: message })}\n\n`,
      );
    } finally {
      res.end();
    }
  }

  /**
   * Non-streaming chat endpoint
   * POST /api/chat
   */
  @Post()
  async chat(
    @CurrentUser() user: RequestUser,
    @Body() input: ChatMessageInput,
  ): Promise<{ message: string; conversationId: string }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const validated = ChatMessageSchema.parse(input);

    this.logger.log(`Chat request from user ${user.id}`);

    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
    };

    return this.chatService.getResponse(validated, userContext);
  }

  /**
   * Stream chat for agent clients (Slack, API)
   * POST /api/chat/agent-stream
   *
   * Differences from /stream:
   * - Accepts conversation history in request body (client manages history)
   * - Generates/returns conversation ID for future context graph integration
   * - Stores conversation in Redis for tracing
   */
  @Post('agent-stream')
  async agentStream(
    @CurrentUser() user: RequestUser,
    @Body() input: AgentStreamRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const validated = AgentStreamRequestSchema.parse(input);

    this.logger.log(
      `Agent stream request from user ${user.id}, conversationId=${validated.conversationId ?? 'new'}`,
    );

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    try {
      const userContext = {
        userId: user.id,
        userName: user.name ?? null,
        userEmail: user.email ?? 'unknown@example.com',
        organizationId: user.organizationId,
        organizationName: user.organizationName ?? null,
      };

      const generator = this.chatService.streamAgentChat(
        validated.message,
        validated.history,
        userContext,
        validated.conversationId,
        validated.linearContext,
      );

      for await (const event of generator) {
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        if (event.type === 'error' || event.type === 'done') {
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Agent stream error: ${message}`);
      res.write(
        `data: ${JSON.stringify({ type: 'error', error: message })}\n\n`,
      );
    } finally {
      res.end();
    }
  }

  /**
   * Confirm a pending action (task create/update/assign)
   * Called by desktop when user confirms in the preview card
   * POST /api/chat/confirm-action
   */
  @Post('confirm-action')
  async confirmAction(
    @CurrentUser() user: RequestUser,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const parsed = ConfirmActionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((e: z.ZodIssue) => e.message).join('; '),
      );
    }

    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
    };

    return this.chatService.confirmAction(
      userContext,
      parsed.data.pendingId,
      parsed.data.confirmed,
      parsed.data.modifications,
    );
  }
}
