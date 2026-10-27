import { timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import type { Response } from 'express';
import { z } from 'zod';
import { Public } from '../../common';
import { CHAT_ARTIFACT_KINDS } from '../../database/schema/chat-artifacts';
import { ArtifactGenerationService } from './artifact-generation.service';
import {
  ARTIFACT_ID_PATTERN,
  ARTIFACT_TITLE_MAX_LENGTH,
  toChatArtifactSummary,
  type ArtifactStreamEvent,
  type ChatArtifactSummary,
} from './artifact.types';
import { ChatArtifactsService } from './chat-artifacts.service';

const GenerateBodySchema = z.object({
  userId: z.string().min(1),
  organizationId: z.string().min(1),
  conversationId: z.string().min(1).max(200),
  toolCallId: z.string().min(1).max(200).optional(),
  kind: z.enum(CHAT_ARTIFACT_KINDS),
  title: z.string().trim().min(1).max(ARTIFACT_TITLE_MAX_LENGTH),
  brief: z.string().trim().min(1).max(60_000),
  style: z.string().trim().max(2_000).optional(),
  reviseArtifactId: z.string().regex(ARTIFACT_ID_PATTERN).optional(),
  userMessage: z.string().max(8_000).optional(),
  /** Analytics surface, e.g. `task-chat`. */
  surface: z.string().min(1).max(60).optional(),
});

const ListQuerySchema = z.object({
  userId: z.string().min(1),
  organizationId: z.string().min(1),
  conversationId: z.string().min(1).max(200),
  /** `latest`: newest version of each file. `history`: every version, oldest first. */
  scope: z.enum(['latest', 'history']).default('latest'),
});

/** One line of the generate response (NDJSON). */
export type InternalArtifactLine =
  | ArtifactStreamEvent
  | { type: 'result'; artifact: ChatArtifactSummary }
  | { type: 'error'; error: string };

export type InternalArtifactListItem = ChatArtifactSummary & { createdAt: string };

function isValidServiceKey(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return (
    providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer)
  );
}

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new HttpException(
      parsed.error.issues.map((issue) => issue.message).join('; '),
      HttpStatus.BAD_REQUEST,
    );
  }
  return parsed.data;
}

/**
 * Chat files for agents in other services (task-management's task chat).
 * Same generator, storage, and chat_artifacts rows as the home chat.
 */
@Controller('internal/chat-artifacts')
export class ChatArtifactsInternalController {
  private readonly logger = new Logger(ChatArtifactsInternalController.name);

  constructor(
    private readonly generation: ArtifactGenerationService,
    private readonly artifacts: ChatArtifactsService,
  ) {}

  /**
   * POST /internal/chat-artifacts/generate
   * Streams NDJSON: `artifact` progress lines, then one `result` or `error`.
   */
  @Post('generate')
  @Public()
  async generate(
    @Headers('x-internal-service-key') internalKey: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ): Promise<void> {
    if (!isValidServiceKey(internalKey, process.env.INTERNAL_SERVICE_KEY)) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    const input = parseOrThrow(GenerateBodySchema, body);

    // The caller hanging up (the user stopped the chat) stops the generation.
    const aborter = new AbortController();
    res.on('close', () => aborter.abort());
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const write = (line: InternalArtifactLine) => {
      if (!res.writableEnded) res.write(`${JSON.stringify(line)}\n`);
    };

    try {
      const artifact = await this.generation.createArtifact({
        userId: input.userId,
        organizationId: input.organizationId,
        conversationId: input.conversationId,
        toolCallId: input.toolCallId ?? createId(),
        kind: input.kind,
        title: input.title,
        brief: input.brief,
        style: input.style,
        reviseArtifactId: input.reviseArtifactId,
        userMessage: input.userMessage,
        emit: write,
        abortSignal: aborter.signal,
        analytics: {
          distinctId: input.userId,
          traceId: input.conversationId,
          groups: { organization: input.organizationId },
          properties: {
            surface: input.surface ?? 'internal-chat-artifact',
            kind: input.kind,
            revision: Boolean(input.reviseArtifactId),
          },
        },
      });
      write({ type: 'result', artifact });
    } catch (error) {
      this.logger.warn(`[Artifacts] Internal generate failed: ${error}`);
      write({ type: 'error', error: 'The file could not be created.' });
    } finally {
      res.end();
    }
  }

  /** GET /internal/chat-artifacts?userId&organizationId&conversationId&scope */
  @Get()
  @Public()
  async list(
    @Headers('x-internal-service-key') internalKey: string | undefined,
    @Query() query: unknown,
  ): Promise<{ artifacts: InternalArtifactListItem[] }> {
    if (!isValidServiceKey(internalKey, process.env.INTERNAL_SERVICE_KEY)) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    const input = parseOrThrow(ListQuerySchema, query);
    const owner = { userId: input.userId, organizationId: input.organizationId };
    const rows =
      input.scope === 'history'
        ? await this.artifacts.listHistoryForConversation(input.conversationId, owner)
        : await this.artifacts.listForConversation(input.conversationId, owner);
    return {
      artifacts: rows.map((row) => ({
        ...toChatArtifactSummary(row),
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }
}
