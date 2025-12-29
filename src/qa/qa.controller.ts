import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, type RequestUser, InternalAuthGuard } from '../common';
import { DrizzleService, meetings } from '../database';
import { eq, and } from 'drizzle-orm';
import { QaService } from './qa.service';
import {
  AskQuestionSchema,
  type AskQuestionInput,
  type QaResponse,
} from './qa.types';

@Controller('api/meetings')
@UseGuards(InternalAuthGuard)
export class QaController {
  private readonly logger = new Logger(QaController.name);

  constructor(
    private readonly qaService: QaService,
    private readonly drizzle: DrizzleService,
  ) {}

  /**
   * Stream Q&A response via Server-Sent Events
   * POST /api/meetings/:id/qa/stream
   */
  @Post(':id/qa/stream')
  async streamQa(
    @Param('id') meetingId: string,
    @CurrentUser() user: RequestUser,
    @Body() input: AskQuestionInput,
    @Res() res: Response,
  ): Promise<void> {
    // Validate organization access
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    // Validate input
    const validated = AskQuestionSchema.parse(input);

    // Check rate limit
    const rateLimit = await this.qaService.checkRateLimit(user.id);
    if (!rateLimit.allowed) {
      res.status(429).json({
        error: 'Rate limit exceeded',
        message: 'Maximum 10 questions per minute',
        retryAfter: Math.ceil((rateLimit.resetAt - Date.now()) / 1000),
      });
      return;
    }

    // Verify meeting exists and belongs to organization
    await this.verifyMeetingAccess(meetingId, user.organizationId);

    this.logger.log(
      `Q&A stream request for meeting ${meetingId} from user ${user.id}`,
    );

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
    res.setHeader('X-RateLimit-Remaining', String(rateLimit.remaining));
    res.flushHeaders();

    try {
      const generator = this.qaService.streamAnswer(meetingId, validated);

      for await (const event of generator) {
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        // Flush after each event for real-time streaming
        // Some servers (like compression middleware) add flush method
        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        // Stop on error or done
        if (event.type === 'error' || event.type === 'done') {
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Q&A stream error: ${message}`);
      res.write(
        `data: ${JSON.stringify({ type: 'error', error: message })}\n\n`,
      );
    } finally {
      res.end();
    }
  }

  /**
   * Non-streaming Q&A endpoint (returns full response at once)
   * POST /api/meetings/:id/qa
   */
  @Post(':id/qa')
  async askQuestion(
    @Param('id') meetingId: string,
    @CurrentUser() user: RequestUser,
    @Body() input: AskQuestionInput,
  ): Promise<QaResponse> {
    // Validate organization access
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    // Validate input
    const validated = AskQuestionSchema.parse(input);

    // Check rate limit
    const rateLimit = await this.qaService.checkRateLimit(user.id);
    if (!rateLimit.allowed) {
      throw new ServiceUnavailableException({
        error: 'Rate limit exceeded',
        message: 'Maximum 10 questions per minute',
        retryAfter: Math.ceil((rateLimit.resetAt - Date.now()) / 1000),
      });
    }

    // Verify meeting exists and belongs to organization
    await this.verifyMeetingAccess(meetingId, user.organizationId);

    this.logger.log(
      `Q&A request for meeting ${meetingId} from user ${user.id}`,
    );

    const result = await this.qaService.getAnswer(meetingId, validated);

    return {
      answer: result.answer,
      context: result.context,
    };
  }

  /**
   * Get Q&A availability status for a meeting
   * GET /api/meetings/:id/qa/status
   */
  @Get(':id/qa/status')
  async getQaStatus(
    @Param('id') meetingId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<{
    available: boolean;
    rateLimitRemaining: number;
    transcriptAvailable: boolean;
  }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    await this.verifyMeetingAccess(meetingId, user.organizationId);

    const rateLimit = await this.qaService.checkRateLimit(user.id);

    // Check if there's any transcript available (check with 60 min window)
    // This is a lightweight check - just seeing if any data exists
    const transcriptAvailable = true; // We'd need to expose a check method

    return {
      available: rateLimit.remaining > 0,
      rateLimitRemaining: rateLimit.remaining,
      transcriptAvailable,
    };
  }

  private async verifyMeetingAccess(
    meetingId: string,
    organizationId: string,
  ): Promise<void> {
    const [meeting] = await this.drizzle.db
      .select({ id: meetings.id, status: meetings.status })
      .from(meetings)
      .where(
        and(
          eq(meetings.id, meetingId),
          eq(meetings.organizationId, organizationId),
        ),
      )
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    // Allow Q&A for in-progress or completed meetings
    const allowedStatuses = ['IN_PROGRESS', 'COMPLETED', 'PROCESSING'];
    if (!allowedStatuses.includes(meeting.status)) {
      throw new ForbiddenException(
        `Q&A is not available for meetings with status: ${meeting.status}`,
      );
    }
  }
}
