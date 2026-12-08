import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  ConflictException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser, type RequestUser, InternalAuthGuard, ZodValidationPipe } from '../common';
import {
  VoiceDecisionSchema,
  VoiceTurnSchema,
  VoiceTurnService,
  type VoiceTurnInput,
} from './voice-turn.service';
import { RequireAdminOrOwner } from '../common/guards/permissions.guard';
import { toUserFacingStreamError } from '../common/utils/stream-error';
import { ChatService } from './chat.service';
import { EvalFailureService } from './evals/eval-failure.service';
import { ClientToolBridge } from './client-tools/client-tool-bridge.service';
import { BrowserExtensionService } from './client-tools/browser-extension.service';
import {
  type LocalAgentBrowserCall,
  LocalAgentBrowserCallSchema,
  type LocalAgentBrowserResponse,
  runLocalAgentBrowserCall,
} from './client-tools/local-agent-browser';
import {
  ClientToolResultBodySchema,
  getSupportedBrowserCapability,
} from './client-tools/client-tool.types';
import type { ReplayRunResult, Run } from './run.types';
import {
  ChatMessageSchema,
  AgentStreamRequestSchema,
  type ChatMessageInput,
  type AgentStreamRequest,
  type MessagePart,
} from './chat.types';
import {
  HOME_CHAT_CONFIRMATION_ACTIONS,
  HOME_CHAT_CONFIRMATION_ARTIFACT_TYPES,
} from '../database/schema/home-chat';
import { CHAT_ARTIFACT_KINDS } from '../database/schema/chat-artifacts';
import { ChatArtifactsService } from './artifacts/chat-artifacts.service';
import type { ChatArtifactContent, ChatArtifactSummary } from './artifacts/artifact.types';

const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

const ConfirmActionSchema = z.object({
  pendingId: z.string().min(1),
  confirmed: z.boolean(),
  modifications: z.record(z.string(), z.unknown()).optional(),
  /**
   * The desktop's word that the Letter for this pendingId was on screen,
   * waiting, when the user said yes. Absent (older desktops) means no: a
   * Gmail Send is then left to the user.
   */
  letterShown: z.boolean().optional(),
});

const ChatIntentSchema = z.enum([
  'meeting',
  'task',
  'calendar',
  'slack',
  'vercel',
  'github',
  'posthog',
  'notion',
  'gmail',
  'web',
  'browser',
  'artifact',
  'insights',
  'general',
]);

const EvalHistoryMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1),
});

const ProductionFailureSchema = z.object({
  traceId: z.string().min(1),
  conversationId: z.string().min(1),
  userId: z.string().min(1),
  intent: ChatIntentSchema,
  expectedIntent: ChatIntentSchema.optional(),
  toolsCalled: z.array(z.string()).default([]),
  expectedTools: z.array(z.string()).optional(),
  responseText: z.string().default(''),
  userMessage: z.string().min(1),
  history: z.array(EvalHistoryMessageSchema).default([]),
  failureType: z.enum([
    'wrong_intent',
    'wrong_tools',
    'empty_response',
    'injection_detected',
    'timeout',
  ]),
  timestamp: z.string().min(1),
});

const ReplayRunSchema = z.object({
  model: z.string().min(1).optional(),
  intent: ChatIntentSchema.optional(),
});

const HomeChatPastedTextDisplayPartSchema = z
  .object({
    type: z.literal('pasted_text'),
    label: z.string().trim().min(1).max(160),
    text: z.string().min(1).max(100_000),
  })
  .strict();

const HomeChatAttachedDocumentDisplayPartSchema = z
  .object({
    type: z.literal('attached_document'),
    documentId: z.string().regex(/^doc_[a-f0-9]{32}$/),
    name: z.string().trim().min(1).max(255),
  })
  .strict();

const HomeChatAssistantConfirmationDisplayPartSchema = z
  .object({
    type: z.literal('assistant_confirmation'),
    pendingId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    artifactType: z.enum(HOME_CHAT_CONFIRMATION_ARTIFACT_TYPES),
    toolName: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z][A-Za-z0-9_.:-]*$/),
    preview: z
      .object({
        action: z.enum(HOME_CHAT_CONFIRMATION_ACTIONS).optional(),
        title: z.string().trim().min(1).max(300).optional(),
        description: z.string().trim().min(1).max(2_000).optional(),
        providerType: z.string().trim().min(1).max(32).optional(),
        destructive: z.boolean().optional(),
        requiresConfirmation: z.boolean().optional(),
      })
      .strict(),
    confirmationState: z.literal('pending'),
  })
  .strict();

const HomeChatAssistantConfirmationReceiptDisplayPartSchema = z
  .object({
    type: z.literal('assistant_confirmation_receipt'),
    pendingId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
    state: z.enum(['succeeded', 'failed', 'cancelled', 'in_progress']),
    retryable: z.boolean(),
  })
  .strict();

const HomeChatFollowUpSuggestionsDisplayPartSchema = z
  .object({
    type: z.literal('follow_up_suggestions'),
    suggestions: z.array(z.string().trim().min(1).max(48)).min(2).max(3),
  })
  .strict();

// Ids, kinds, and ownership are checked again in HomeChatHistoryService.
const HomeChatGeneratedArtifactDisplayPartSchema = z
  .object({
    type: z.literal('generated_artifact'),
    artifactId: z
      .string()
      .trim()
      .regex(/^art_[a-z0-9]{1,64}$/),
    kind: z.enum(CHAT_ARTIFACT_KINDS),
    title: z.string().trim().min(1).max(300),
    version: z.number().int().min(1).max(10_000),
    mimeType: z.string().trim().min(1).max(128),
  })
  .strict();

const HomeChatDisplayPartSchema = z.discriminatedUnion('type', [
  HomeChatPastedTextDisplayPartSchema,
  HomeChatAttachedDocumentDisplayPartSchema,
  HomeChatAssistantConfirmationDisplayPartSchema,
  HomeChatAssistantConfirmationReceiptDisplayPartSchema,
  HomeChatFollowUpSuggestionsDisplayPartSchema,
  HomeChatGeneratedArtifactDisplayPartSchema,
]);

const SyncHomeChatMessageSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.string(),
    displayParts: z.array(HomeChatDisplayPartSchema).max(8).optional(),
  })
  .strict()
  .superRefine((message, context) => {
    for (const [index, part] of (message.displayParts ?? []).entries()) {
      const allowed =
        (message.role === 'user' &&
          (part.type === 'pasted_text' || part.type === 'attached_document')) ||
        (message.role === 'assistant' &&
          (part.type === 'assistant_confirmation' ||
            part.type === 'assistant_confirmation_receipt' ||
            part.type === 'follow_up_suggestions' ||
            part.type === 'generated_artifact'));
      if (!allowed) {
        context.addIssue({
          code: 'custom',
          path: ['displayParts', index, 'type'],
          message:
            message.role === 'user'
              ? 'User display parts must be pasted text or attached documents'
              : 'Assistant display parts must be confirmation, follow-up, or generated file metadata',
        });
      }
    }
  });

const RenameHomeChatSessionSchema = z.object({
  title: z.string().trim().min(1).max(200),
});

const SyncHomeChatSessionSchema = z.object({
  messages: z.array(SyncHomeChatMessageSchema).min(1).max(200),
});

/** Space written while a local-agent browser call waits (see browserCall). */
const BROWSER_CALL_KEEPALIVE_MS = 15_000;

@Controller('chat')
@UseGuards(InternalAuthGuard)
export class ChatController {
  private readonly logger = new Logger(ChatController.name);

  constructor(
    private readonly chatService: ChatService,
    private readonly evalFailureService: EvalFailureService,
    private readonly clientToolBridge: ClientToolBridge,
    private readonly chatArtifacts: ChatArtifactsService,
    private readonly voiceTurns: VoiceTurnService,
    @Optional() private readonly browserExtension?: BrowserExtensionService,
  ) {}

  /**
   * Whether the user's Chrome (Flow in Chrome) is connected right now.
   * GET /api/chat/browser-status
   */
  @Get('browser-status')
  async browserStatus(@CurrentUser() user: RequestUser): Promise<{ chrome: { online: boolean } }> {
    const online = (await this.browserExtension?.isOnline(user.id).catch(() => false)) ?? false;
    return { chrome: { online } };
  }

  /**
   * One browser call for an agent running on the user's Mac (Codex, Claude,
   * Grok driven by the desktop app), sent to Flow in Chrome.
   * POST /api/chat/browser-call
   *
   * Calls can wait minutes (browserWaitForUser), so headers go out at once
   * and a space is written every 15s until the JSON body; leading whitespace
   * keeps it valid JSON and stops proxies closing an idle response.
   */
  @Post('browser-call')
  async browserCall(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(LocalAgentBrowserCallSchema)) input: LocalAgentBrowserCall,
    @Res() res: Response,
  ): Promise<void> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    const aborter = new AbortController();
    res.on('close', () => aborter.abort());
    res.status(200).setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.flushHeaders();
    const keepAlive = setInterval(() => res.write(' '), BROWSER_CALL_KEEPALIVE_MS);
    let body: LocalAgentBrowserResponse;
    try {
      body = this.browserExtension
        ? await runLocalAgentBrowserCall(
            {
              bridge: this.clientToolBridge,
              extension: this.browserExtension,
            },
            { id: user.id, organizationId: user.organizationId },
            input,
            aborter.signal,
          )
        : {
            ok: false,
            error: { code: 'CHROME_OFFLINE', message: "Flow in Chrome isn't available." },
          };
    } catch (error) {
      this.logger.warn(
        `[LocalAgentBrowser] ${input.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      body = { ok: false, error: { code: 'INTERNAL', message: 'The browser call failed.' } };
    } finally {
      clearInterval(keepAlive);
    }
    if (!res.writableEnded) res.end(JSON.stringify(body));
  }

  /**
   * One spoken turn: the normal agent, answered as a short spoken reply.
   * POST /api/chat/voice-turn (SSE: conversation, status, reply | error)
   */
  /**
   * The user's spoken answer to a yes/no the voice agent asked: yes, no, or
   * other (a new request). POST /api/chat/voice-decision
   */
  @Post('voice-decision')
  async voiceDecision(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(VoiceDecisionSchema)) input: z.infer<typeof VoiceDecisionSchema>,
  ): Promise<{ answer: 'yes' | 'no' | 'other' }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    return { answer: await this.voiceTurns.classifyDecision(input.question, input.transcript) };
  }

  @Post('voice-turn')
  async voiceTurn(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(VoiceTurnSchema)) input: VoiceTurnInput,
    @Res() res: Response,
  ): Promise<void> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const abortController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) abortController.abort();
    });
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.socket?.setNoDelay(true);

    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
      role: user.role,
      permissions: user.permissions,
    };

    try {
      for await (const event of this.voiceTurns.run(input, userContext, abortController.signal)) {
        if (abortController.signal.aborted || res.destroyed) break;
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    } catch (error) {
      this.logger.error(`Voice turn failed: ${String(error)}`);
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: 'The agent could not answer' })}\n\n`);
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  /**
   * Stream chat response via Server-Sent Events
   * POST /api/chat/stream
   * Supports both legacy format (message string) and new format (parts array with files)
   */
  @Post('stream')
  async streamChat(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(ChatMessageSchema)) input: ChatMessageInput,
    @Res() res: Response,
  ): Promise<void> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const abortController = new AbortController();
    const abortOnDisconnect = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once('close', abortOnDisconnect);
    let terminalEventSent = false;

    // Log request with file count if multimodal
    const fileParts =
      input.parts?.filter((p): p is MessagePart & { type: 'file' } => p.type === 'file') || [];
    this.logger.log(
      `Chat stream request from user ${user.id}${fileParts.length > 0 ? ` with ${fileParts.length} file(s)` : ''}`,
    );

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    // Disable Nagle on the underlying TCP socket. Without this, small SSE
    // chunks (LLM tokens are typically 1–10 chars each) sit in the kernel
    // buffer up to ~200ms while Nagle waits for more data — clients then see
    // the response arrive in a single burst at the end. We need each
    // `res.write` to flush immediately. Express's `res.flush()` is a no-op
    // here because no compression middleware adds it.
    res.socket?.setNoDelay(true);

    // Browser-agent turns can sit silent for minutes while the user reviews a
    // fill. SSE comments keep proxies from closing the idle connection; the
    // desktop parser ignores lines starting with ':'.
    const heartbeat = getSupportedBrowserCapability(input.clientCapabilities)
      ? setInterval(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, SSE_HEARTBEAT_INTERVAL_MS)
      : null;

    try {
      const userContext = {
        userId: user.id,
        userName: user.name ?? null,
        userEmail: user.email ?? 'unknown@example.com',
        organizationId: user.organizationId,
        organizationName: user.organizationName ?? null,
        role: user.role,
        permissions: user.permissions,
      };

      const generator = this.chatService.streamChat(
        input,
        userContext,
        undefined,
        abortController.signal,
      );

      for await (const event of generator) {
        if (abortController.signal.aborted || res.destroyed) {
          break;
        }
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        if (event.type === 'error' || event.type === 'done') {
          terminalEventSent = true;
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Chat stream error: ${message}`);
      if (!abortController.signal.aborted && !terminalEventSent && !res.destroyed) {
        // Raw error text (provider payloads, stack fragments) must not reach chat.
        res.write(
          `data: ${JSON.stringify({ type: 'error', error: toUserFacingStreamError(error) })}\n\n`,
        );
        terminalEventSent = true;
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      res.off('close', abortOnDisconnect);
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  }

  /**
   * Result of a tool the desktop ran for a chat stream (browser agent).
   * POST /api/chat/client-tool-result
   * 404: unknown, expired, or another user's call. 409: already answered.
   */
  @Post('client-tool-result')
  @HttpCode(200)
  async clientToolResult(
    @CurrentUser() user: RequestUser,
    @Body() body: unknown,
  ): Promise<{ accepted: true }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const parsed = ClientToolResultBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((e: z.ZodIssue) => e.message).join('; '),
      );
    }

    const outcome = await this.clientToolBridge.acceptResult(user.id, parsed.data);
    if (outcome === 'not_found') {
      throw new NotFoundException('Client tool call not found or expired');
    }
    if (outcome === 'already_answered') {
      throw new ConflictException('Client tool call was already answered');
    }
    return { accepted: true };
  }

  /**
   * Non-streaming chat endpoint
   * POST /api/chat
   */
  @Post()
  async chat(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(ChatMessageSchema)) input: ChatMessageInput,
  ): Promise<{ message: string; conversationId: string }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    this.logger.log(`Chat request from user ${user.id}`);

    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
      role: user.role,
      permissions: user.permissions,
    };

    return this.chatService.getResponse(input, userContext);
  }

  /**
   * Stream chat for agent clients (Slack, iMessage, API)
   * POST /api/chat/agent-stream
   *
   * Differences from /stream:
   * - Accepts conversation history in request body (client manages history)
   * - Generates/returns a conversation ID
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

    const abortController = new AbortController();
    const abortOnDisconnect = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once('close', abortOnDisconnect);
    let terminalEventSent = false;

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
    // See chat-stream comment: disable Nagle so each token is its own packet.
    res.socket?.setNoDelay(true);

    try {
      const userContext = {
        userId: user.id,
        userName: user.name ?? null,
        userEmail: user.email ?? 'unknown@example.com',
        organizationId: user.organizationId,
        organizationName: user.organizationName ?? null,
        role: user.role,
        permissions: user.permissions,
      };

      const generator = this.chatService.streamAgentChat(
        validated.message,
        validated.history,
        userContext,
        validated.conversationId,
        validated.source,
        validated.channelContext,
        abortController.signal,
      );

      for await (const event of generator) {
        if (abortController.signal.aborted || res.destroyed) {
          break;
        }
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        if (event.type === 'error' || event.type === 'done') {
          terminalEventSent = true;
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Agent stream error: ${message}`);
      if (!abortController.signal.aborted && !terminalEventSent && !res.destroyed) {
        // Raw error text (provider payloads, stack fragments) must not reach chat.
        res.write(
          `data: ${JSON.stringify({ type: 'error', error: toUserFacingStreamError(error) })}\n\n`,
        );
        terminalEventSent = true;
      }
    } finally {
      res.off('close', abortOnDisconnect);
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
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
      role: user.role,
      permissions: user.permissions,
    };

    return this.chatService.confirmAction(
      userContext,
      parsed.data.pendingId,
      parsed.data.confirmed,
      parsed.data.modifications,
      parsed.data.letterShown === true,
    );
  }

  @Get('runs/:runId')
  @RequireAdminOrOwner()
  async getRun(@CurrentUser() user: RequestUser, @Param('runId') runId: string): Promise<Run> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
      role: user.role,
      permissions: user.permissions,
    };

    const run = await this.chatService.getRun(runId, userContext);
    if (!run) {
      throw new BadRequestException('Run not found');
    }

    return run;
  }

  @Get('conversations/:conversationId/runs')
  @RequireAdminOrOwner()
  async getConversationRuns(
    @CurrentUser() user: RequestUser,
    @Param('conversationId') conversationId: string,
    @Query('limit') limitRaw?: string,
  ): Promise<Run[]> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const limit = Math.max(1, Math.min(Number(limitRaw ?? 10) || 10, 50));
    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
      role: user.role,
      permissions: user.permissions,
    };

    return this.chatService.getConversationRuns(conversationId, userContext, limit);
  }

  @Post('runs/:runId/replay')
  @RequireAdminOrOwner()
  async replayRun(
    @CurrentUser() user: RequestUser,
    @Param('runId') runId: string,
    @Body() body: unknown,
  ): Promise<ReplayRunResult> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const parsed = ReplayRunSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((issue: z.ZodIssue) => issue.message).join('; '),
      );
    }

    const userContext = {
      userId: user.id,
      userName: user.name ?? null,
      userEmail: user.email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      organizationName: user.organizationName ?? null,
      role: user.role,
      permissions: user.permissions,
    };

    const replayResult = await this.chatService.replayRun(runId, userContext, parsed.data);
    if (!replayResult) {
      throw new BadRequestException('Run not found');
    }

    return replayResult;
  }

  @Post('eval/failure')
  async submitEvalFailure(@Body() body: unknown): Promise<Record<string, unknown>> {
    const parsed = ProductionFailureSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((issue: z.ZodIssue) => issue.message).join('; '),
      );
    }

    const record = await this.evalFailureService.saveFailure(parsed.data);
    return {
      id: record.id,
      status: record.status,
      generatedEvalCaseId: record.generatedEvalCase.id,
      generatedEvalCaseCategory: record.generatedEvalCase.category,
    };
  }

  @Get('eval/failures')
  @RequireAdminOrOwner()
  async listEvalFailures(
    @Query('limit') limitRaw?: string,
    @Query('status') statusRaw?: 'open' | 'resolved' | 'all',
  ): Promise<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(Number(limitRaw ?? 20) || 20, 100));
    const status = statusRaw ?? 'open';
    const failures = await this.evalFailureService.listFailures(limit, status);

    return {
      total: failures.length,
      failures,
    };
  }

  @Post('eval/failure/:failureId/resolve')
  @RequireAdminOrOwner()
  async resolveEvalFailure(
    @Param('failureId') failureId: string,
  ): Promise<Record<string, unknown>> {
    const record = await this.evalFailureService.resolveFailure(failureId);
    if (!record) {
      throw new BadRequestException('Eval failure not found');
    }

    return {
      id: record.id,
      status: record.status,
      resolvedAt: record.resolvedAt,
    };
  }

  /**
   * List the user's recent homepage chat sessions (last 3).
   * GET /api/chat/home/sessions
   */
  @Get('home/sessions')
  async listHomeChatSessions(
    @CurrentUser() user: RequestUser,
  ): Promise<{
    sessions: Awaited<ReturnType<ChatService['listHomeChatSessions']>>;
    meetingChats: Awaited<ReturnType<ChatService['listMeetingChats']>>;
  }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    const [sessions, meetingChats] = await Promise.all([
      this.chatService.listHomeChatSessions(user.id, user.organizationId),
      this.chatService.listMeetingChats(user.id, user.organizationId),
    ]);
    return { sessions, meetingChats };
  }

  /**
   * Rename a homepage chat.
   * PATCH /api/chat/home/sessions/:sessionId
   */
  @Patch('home/sessions/:sessionId')
  async renameHomeChatSession(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<{ ok: true }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    const { title } = RenameHomeChatSessionSchema.parse(body);
    await this.chatService.renameHomeChatSession(sessionId, user.id, user.organizationId, title);
    return { ok: true };
  }

  /**
   * Delete the caller's conversation in a meeting's Ask tab.
   * DELETE /api/chat/home/meeting-chats/:meetingId
   */
  @Delete('home/meeting-chats/:meetingId')
  async deleteMeetingChat(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
  ): Promise<{ ok: true }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    await this.chatService.deleteMeetingChat(meetingId, user.id, user.organizationId);
    return { ok: true };
  }

  /**
   * Load a homepage chat session and seed Redis for resume.
   * GET /api/chat/home/sessions/:sessionId/messages
   */
  @Get('home/sessions/:sessionId/messages')
  async getHomeChatSessionMessages(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
  ): Promise<Awaited<ReturnType<ChatService['loadHomeChatSessionForResume']>>> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    return this.chatService.loadHomeChatSessionForResume(sessionId, user.id, user.organizationId);
  }

  /**
   * Persist the full homepage chat thread when the client finishes a session.
   * POST /api/chat/home/sessions/:sessionId/sync
   */
  @Post('home/sessions/:sessionId/sync')
  async syncHomeChatSession(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<{ ok: true }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    const validated = SyncHomeChatSessionSchema.parse(body);
    await this.chatService.syncHomeChatSession(
      sessionId,
      user.id,
      user.organizationId,
      validated.messages,
    );
    return { ok: true };
  }

  /**
   * Delete a homepage chat and forget everything learned from it.
   * DELETE /api/chat/home/sessions/:sessionId
   * 404 unless the caller owns it; 503 (chat kept) if memory can't be cleared.
   */
  @Delete('home/sessions/:sessionId')
  async deleteHomeChatSession(
    @CurrentUser() user: RequestUser,
    @Param('sessionId') sessionId: string,
  ): Promise<{ ok: true }> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    await this.chatService.deleteHomeChatSession(sessionId, user.id, user.organizationId);
    return { ok: true };
  }

  /**
   * A file the chat agent created: summary, inline source (HTML/Markdown),
   * and a 15-minute presigned URL for the deliverable.
   * GET /api/chat/artifacts/:id
   * 404 unless the caller owns it in the same organization.
   */
  @Get('artifacts/:id')
  async getArtifact(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
  ): Promise<ChatArtifactContent> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    return this.chatArtifacts.getContent(id, {
      userId: user.id,
      organizationId: user.organizationId,
    });
  }

  /**
   * Every version of a created file, oldest first.
   * GET /api/chat/artifacts/:id/versions
   */
  @Get('artifacts/:id/versions')
  async getArtifactVersions(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
  ): Promise<ChatArtifactSummary[]> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    return this.chatArtifacts.getVersions(id, {
      userId: user.id,
      organizationId: user.organizationId,
    });
  }
}
