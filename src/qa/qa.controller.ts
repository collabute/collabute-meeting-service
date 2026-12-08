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
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, type RequestUser, InternalAuthGuard } from '../common';
import { DrizzleService, meetings } from '../database';
import { eq } from 'drizzle-orm';
import { QaService } from './qa.service';
import {
  AskQuestionSchema,
  MeetingRetrievalEvidenceSchema,
  type AskQuestionInput,
  type MeetingRetrievalEvidenceInput,
  type MeetingRetrievalEvidenceResponse,
  type QaResponse,
} from './qa.types';
import { getSupportedBrowserCapability } from '../chat/client-tools/client-tool.types';
import { MeetingAccessService } from '../meetings/services/meeting-access.service';

const QA_SSE_HEARTBEAT_INTERVAL_MS = 15_000;

@Controller('meetings')
@UseGuards(InternalAuthGuard)
export class QaController {
  private readonly logger = new Logger(QaController.name);

  constructor(
    private readonly qaService: QaService,
    private readonly drizzle: DrizzleService,
    private readonly accessService: MeetingAccessService,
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

    // Verify meeting exists and belongs to organization
    await this.verifyMeetingAccess(meetingId, user);

    this.logger.log(`Q&A stream request for meeting ${meetingId} from user ${user.id}`);

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
    res.flushHeaders();
    res.socket?.setNoDelay(true);

    const heartbeat = getSupportedBrowserCapability(validated.clientCapabilities)
      ? setInterval(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, QA_SSE_HEARTBEAT_INTERVAL_MS)
      : null;

    const abortController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const generator = this.qaService.streamAnswer(
        meetingId,
        user.id,
        validated,
        user.organizationId,
        user.email,
        abortController.signal,
        {
          userName: user.name ?? null,
          organizationName: user.organizationName ?? null,
          role: user.role,
          permissions: user.permissions,
        },
      );

      for await (const event of generator) {
        if (abortController.signal.aborted || res.destroyed) break;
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
      if (!abortController.signal.aborted && !res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`);
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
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

    // Verify meeting exists and belongs to organization
    await this.verifyMeetingAccess(meetingId, user);

    this.logger.log(`Q&A request for meeting ${meetingId} from user ${user.id}`);

    const result = await this.qaService.getAnswer(
      meetingId,
      user.id,
      validated,
      user.organizationId,
      user.email,
    );

    return result;
  }

  /**
   * Get conversation messages for a meeting
   * GET /api/meetings/:id/qa/messages
   */
  @Get(':id/qa/messages')
  async getMessages(
    @Param('id') meetingId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<{
    messages: Array<{
      role: 'user' | 'assistant';
      content: string;
      createdAt: string;
    }>;
  }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    await this.verifyMeetingAccess(meetingId, user);

    const messages = await this.qaService.getMessages(meetingId, user.id);
    return { messages };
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

    await this.verifyMeetingAccess(meetingId, user);

    const transcriptAvailable = await this.qaService.hasTranscript(meetingId);

    return {
      available: transcriptAvailable,
      rateLimitRemaining: 999,
      transcriptAvailable,
    };
  }

  /**
   * Concise retrieval endpoint for transcript snippets + decisions.
   * POST /api/meetings/:id/qa/retrieval-evidence
   */
  @Post(':id/qa/retrieval-evidence')
  async getRetrievalEvidence(
    @Param('id') meetingId: string,
    @CurrentUser() user: RequestUser,
    @Body() input: MeetingRetrievalEvidenceInput,
  ): Promise<MeetingRetrievalEvidenceResponse> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const validated = MeetingRetrievalEvidenceSchema.parse(input);
    await this.verifyMeetingAccess(meetingId, user);

    return this.qaService.getMeetingRetrievalEvidence(meetingId, validated);
  }

  private async verifyMeetingAccess(meetingId: string, user: RequestUser): Promise<void> {
    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    });

    const [meeting] = await this.drizzle.db
      .select({ id: meetings.id, status: meetings.status })
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    // Allow Q&A once a meeting is active or its transcript is available.
    const allowedStatuses = ['IN_PROGRESS', 'PROCESSING', 'TRANSCRIPT_READY', 'COMPLETED'];
    if (!allowedStatuses.includes(meeting.status)) {
      throw new ForbiddenException(
        `Q&A is not available for meetings with status: ${meeting.status}`,
      );
    }
  }
}
