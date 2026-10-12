import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createGateway } from '@ai-sdk/gateway';
import { createId } from '@paralleldrive/cuid2';
import { generateImage, streamText } from 'ai';
import { and, eq, max, or } from 'drizzle-orm';
import { VercelAiService, type LlmAnalyticsContext } from '../../ai';
import { DrizzleService } from '../../database';
import { chatArtifacts, type ChatArtifact } from '../../database/schema/chat-artifacts';
import { ArtifactStorageService, buildArtifactObjectKey } from './artifact-storage.service';
import {
  buildArtifactSystemPrompt,
  buildArtifactUserPrompt,
  buildImagePrompt,
} from './artifact-prompts';
import {
  cleanHtmlSource,
  cleanMarkdownSource,
  createThrottledDeltaEmitter,
  detectRtlLanguage,
  rtlLanguageTag,
  StreamingFenceStripper,
  utf8ByteLength,
  type RtlLanguage,
} from './artifact-source';
import {
  ARTIFACT_DELTA_INTERVAL_MS,
  ARTIFACT_GENERATION_TIMEOUT_MS,
  ARTIFACT_IMAGE_MODEL,
  ARTIFACT_KEEPALIVE_INTERVAL_MS,
  ARTIFACT_MAX_FILE_BYTES,
  ARTIFACT_MAX_SOURCE_BYTES,
  ARTIFACT_MIME_TYPES,
  ARTIFACT_PDF_RENDER_TIMEOUT_MS,
  ARTIFACT_TITLE_MAX_LENGTH,
  toChatArtifactSummary,
  type ArtifactProgress,
  type ArtifactStreamEvent,
  type ChatArtifactKind,
  type ChatArtifactSummary,
} from './artifact.types';
import { ChatArtifactsService } from './chat-artifacts.service';
import { markdownToDocx } from './markdown-to-docx';

const ARTIFACT_MAX_OUTPUT_TOKENS = 32_000;
/** A provider that goes quiet this long mid-file is treated as stalled. */
const ARTIFACT_CHUNK_TIMEOUT_MS = 60_000;

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface CreateArtifactRequest {
  userId: string;
  organizationId: string;
  conversationId: string | null;
  toolCallId: string;
  kind: ChatArtifactKind;
  title: string;
  brief: string;
  style?: string;
  reviseArtifactId?: string;
  /** The user's message this turn; the file is written in its language. */
  userMessage?: string;
  emit: (event: ArtifactStreamEvent) => void;
  abortSignal?: AbortSignal;
  analytics?: LlmAnalyticsContext;
}

interface GeneratedArtifact {
  mimeType: string;
  fileKey: string | null;
  sourceKey: string | null;
  sizeBytes: number;
}

interface GenerationContext {
  artifactId: string;
  title: string;
  previousSource: string | null;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
}

/** A failure the chat model can relay to the user as is. */
class ArtifactGenerationError extends Error {}

/**
 * Generates files for the chat agent's createArtifact tool. Runs outside the
 * chat loop on its own model call, streams `artifact` progress events, stores
 * the result in S3, and records a chat_artifacts row (ready or error).
 */
@Injectable()
export class ArtifactGenerationService {
  private readonly logger = new Logger(ArtifactGenerationService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly aiService: VercelAiService,
    private readonly storage: ArtifactStorageService,
    private readonly artifacts: ChatArtifactsService,
  ) {}

  async createArtifact(request: CreateArtifactRequest): Promise<ChatArtifactSummary> {
    const artifactId = `art_${createId()}`;
    const owner = { userId: request.userId, organizationId: request.organizationId };
    const title = normalizeTitle(request.title);
    let version = 1;
    let parentId: string | null = null;
    let previousSource: string | null = null;

    let lastEmitAt = Date.now();
    const emit = (progress: Omit<ArtifactProgress, 'toolCallId' | 'kind' | 'title' | 'version'>) => {
      lastEmitAt = Date.now();
      request.emit({
        type: 'artifact',
        artifact: { toolCallId: request.toolCallId, kind: request.kind, title, version, ...progress },
      });
    };
    const deltas = createThrottledDeltaEmitter(
      (delta) => emit({ status: 'generating', delta }),
      ARTIFACT_DELTA_INTERVAL_MS,
    );
    const keepalive = setInterval(() => {
      if (Date.now() - lastEmitAt >= ARTIFACT_KEEPALIVE_INTERVAL_MS) emit({ status: 'generating' });
    }, ARTIFACT_KEEPALIVE_INTERVAL_MS);

    const timeoutSignal = AbortSignal.timeout(ARTIFACT_GENERATION_TIMEOUT_MS);
    const signal = request.abortSignal
      ? AbortSignal.any([request.abortSignal, timeoutSignal])
      : timeoutSignal;

    try {
      if (!this.storage.isEnabled()) {
        throw new ArtifactGenerationError('File storage is not configured on the server.');
      }

      if (request.reviseArtifactId) {
        const previous = await this.artifacts.findOwned(request.reviseArtifactId, owner);
        if (!previous) {
          throw new ArtifactGenerationError(
            `No file with id ${request.reviseArtifactId} was found. Create a new file instead.`,
          );
        }
        previousSource = await this.loadPreviousSource(previous, request.kind);
        // A revision in another format starts a new file that builds on the old source.
        if (previous.kind === request.kind) {
          parentId = previous.parentId ?? previous.id;
          version = (await this.latestVersion(parentId, owner)) + 1;
        }
      }

      emit({ status: 'generating' });
      const generated = await this.generate(request, {
        artifactId,
        title,
        previousSource,
        signal,
        onDelta: (delta) => deltas.push(delta),
      });
      deltas.flush();

      const row = await this.insertRow({
        id: artifactId,
        organizationId: request.organizationId,
        userId: request.userId,
        conversationId: request.conversationId,
        toolCallId: request.toolCallId,
        parentId,
        version,
        kind: request.kind,
        title,
        mimeType: generated.mimeType,
        fileKey: generated.fileKey,
        sourceKey: generated.sourceKey,
        sizeBytes: generated.sizeBytes,
        status: 'ready',
        error: null,
      });
      emit({ status: 'ready', artifactId });
      return toChatArtifactSummary(row);
    } catch (error) {
      deltas.cancel();
      const message = this.describeError(error, request.abortSignal, timeoutSignal);
      this.logger.warn(
        `[Artifacts] ${request.kind} ${artifactId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      const mimeType = ARTIFACT_MIME_TYPES[request.kind];
      try {
        await this.insertRow({
          id: artifactId,
          organizationId: request.organizationId,
          userId: request.userId,
          conversationId: request.conversationId,
          toolCallId: request.toolCallId,
          parentId,
          version,
          kind: request.kind,
          title,
          mimeType,
          fileKey: null,
          sourceKey: null,
          sizeBytes: null,
          status: 'error',
          error: message,
        });
      } catch (insertError) {
        this.logger.error(`[Artifacts] Failed to record error row ${artifactId}: ${insertError}`);
      }
      emit({ status: 'error', artifactId, error: message });
      return {
        artifactId,
        kind: request.kind,
        title,
        version,
        mimeType,
        sizeBytes: null,
        status: 'error',
        error: message,
        hasFile: false,
      };
    } finally {
      clearInterval(keepalive);
    }
  }

  private async generate(
    request: CreateArtifactRequest,
    context: GenerationContext,
  ): Promise<GeneratedArtifact> {
    if (request.kind === 'image') {
      return this.generateImageArtifact(request, context);
    }

    const rtlLanguage =
      detectRtlLanguage(request.userMessage ?? '') ?? detectRtlLanguage(request.brief);
    const source = await this.generateSource(request, request.kind, rtlLanguage, context);
    const sourceBytes = utf8ByteLength(source);
    const { organizationId } = request;

    if (request.kind === 'docx') {
      const markdownKey = buildArtifactObjectKey(organizationId, context.artifactId, 'source', 'md');
      const docx = await markdownToDocx(source, {
        title: context.title,
        ...this.docxDirection(rtlLanguage ?? detectRtlLanguage(source)),
      });
      assertFileSize(docx.length);
      const fileKey = buildArtifactObjectKey(organizationId, context.artifactId, 'file', 'docx');
      await Promise.all([
        this.storage.put(markdownKey, source, 'text/markdown; charset=utf-8'),
        this.storage.put(fileKey, docx, ARTIFACT_MIME_TYPES.docx),
      ]);
      return {
        mimeType: ARTIFACT_MIME_TYPES.docx,
        fileKey,
        sourceKey: markdownKey,
        sizeBytes: docx.length,
      };
    }

    if (request.kind === 'html') {
      // The HTML is both the deliverable and its own source.
      const key = buildArtifactObjectKey(organizationId, context.artifactId, 'file', 'html');
      await this.storage.put(key, source, 'text/html; charset=utf-8');
      return {
        mimeType: ARTIFACT_MIME_TYPES.html,
        fileKey: key,
        sourceKey: key,
        sizeBytes: sourceBytes,
      };
    }

    const sourceKey = buildArtifactObjectKey(organizationId, context.artifactId, 'source', 'html');
    const [pdf] = await Promise.all([
      this.renderPdf(source, context.signal),
      this.storage.put(sourceKey, source, 'text/html; charset=utf-8'),
    ]);
    let fileKey: string | null = null;
    if (pdf) {
      fileKey = buildArtifactObjectKey(organizationId, context.artifactId, 'file', 'pdf');
      await this.storage.put(fileKey, pdf, ARTIFACT_MIME_TYPES.pdf);
    }
    return {
      mimeType: ARTIFACT_MIME_TYPES.pdf,
      fileKey,
      sourceKey,
      sizeBytes: pdf ? pdf.length : sourceBytes,
    };
  }

  private async generateSource(
    request: CreateArtifactRequest,
    kind: Exclude<ChatArtifactKind, 'image'>,
    rtlLanguage: RtlLanguage | null,
    context: GenerationContext,
  ): Promise<string> {
    const result = streamText({
      model: this.aiService.getArtifactModel(request.analytics),
      instructions: buildArtifactSystemPrompt(kind),
      prompt: buildArtifactUserPrompt({
        kind,
        title: context.title,
        brief: request.brief,
        style: request.style,
        userRequest: request.userMessage,
        rtlLanguage,
        previousSource: context.previousSource,
      }),
      maxOutputTokens: ARTIFACT_MAX_OUTPUT_TOKENS,
      abortSignal: context.signal,
      timeout: { totalMs: ARTIFACT_GENERATION_TIMEOUT_MS, chunkMs: ARTIFACT_CHUNK_TIMEOUT_MS },
    });

    const stripper = new StreamingFenceStripper();
    let finishReason: string | undefined;
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        if (!part.text) continue;
        context.onDelta(stripper.push(part.text));
        if (utf8ByteLength(stripper.text) > ARTIFACT_MAX_SOURCE_BYTES) {
          throw new ArtifactGenerationError(
            'The file grew past the 2 MB limit. Ask for a shorter version.',
          );
        }
        continue;
      }
      if (part.type === 'error') {
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
      if (part.type === 'finish') {
        finishReason = part.finishReason;
      }
    }

    if (finishReason === 'length') {
      throw new ArtifactGenerationError(
        'The file was too long to finish in one pass. Ask for a shorter or simpler version.',
      );
    }

    const source =
      kind === 'docx' ? cleanMarkdownSource(stripper.text) : cleanHtmlSource(stripper.text);
    if (!source) {
      throw new ArtifactGenerationError('The generator returned an empty file.');
    }
    if (kind !== 'docx' && !/<html[\s>]|<body[\s>]|<!doctype html/i.test(source)) {
      throw new ArtifactGenerationError('The generator did not return an HTML document.');
    }
    context.onDelta(stripper.finish(source));
    return source;
  }

  private async generateImageArtifact(
    request: CreateArtifactRequest,
    context: GenerationContext,
  ): Promise<GeneratedArtifact> {
    const apiKey = this.configService.get<string>('AI_GATEWAY_API_KEY');
    if (!apiKey) {
      throw new ArtifactGenerationError(
        'Image generation is not set up on this server (AI_GATEWAY_API_KEY is missing).',
      );
    }

    const gateway = createGateway({ apiKey });
    // Gateway returns ImageModelV4; current `ai` generateImage typings accept V2/V3/string.
    const model = gateway.imageModel(ARTIFACT_IMAGE_MODEL) as unknown as Parameters<
      typeof generateImage
    >[0]['model'];
    const { image } = await generateImage({
      model,
      prompt: buildImagePrompt(request.brief, request.style),
      abortSignal: context.signal,
    });

    const buffer = Buffer.from(image.uint8Array);
    assertFileSize(buffer.length);
    const mimeType = IMAGE_EXTENSIONS[image.mediaType] ? image.mediaType : ARTIFACT_MIME_TYPES.image;
    const fileKey = buildArtifactObjectKey(
      request.organizationId,
      context.artifactId,
      'file',
      IMAGE_EXTENSIONS[mimeType],
    );
    await this.storage.put(fileKey, buffer, mimeType);
    return { mimeType, fileKey, sourceKey: null, sizeBytes: buffer.length };
  }

  /**
   * HTML → PDF through Gotenberg when GOTENBERG_URL is set. Returns null when
   * it is not configured or fails: the source is kept and the client prints it.
   */
  private async renderPdf(html: string, signal: AbortSignal): Promise<Buffer | null> {
    const baseUrl = this.configService.get<string>('GOTENBERG_URL')?.trim().replace(/\/+$/, '');
    if (!baseUrl) return null;

    try {
      const form = new FormData();
      form.append('files', new Blob([html], { type: 'text/html' }), 'index.html');
      form.append('printBackground', 'true');
      form.append('preferCssPageSize', 'true');
      const response = await fetch(`${baseUrl}/forms/chromium/convert/html`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.any([signal, AbortSignal.timeout(ARTIFACT_PDF_RENDER_TIMEOUT_MS)]),
      });
      if (!response.ok) {
        this.logger.warn(`[Artifacts] Gotenberg returned ${response.status}; keeping HTML only`);
        return null;
      }
      const pdf = Buffer.from(await response.arrayBuffer());
      if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        this.logger.warn('[Artifacts] Gotenberg response is not a PDF; keeping HTML only');
        return null;
      }
      if (pdf.length > ARTIFACT_MAX_FILE_BYTES) {
        this.logger.warn(`[Artifacts] Rendered PDF is ${pdf.length} bytes; keeping HTML only`);
        return null;
      }
      return pdf;
    } catch (error) {
      if (signal.aborted) throw error;
      this.logger.warn(`[Artifacts] PDF render failed; keeping HTML only: ${error}`);
      return null;
    }
  }

  private async loadPreviousSource(
    previous: ChatArtifact,
    kind: ChatArtifactKind,
  ): Promise<string | null> {
    if (kind === 'image' || previous.kind === 'image' || !previous.sourceKey) return null;
    try {
      return await this.storage.getText(previous.sourceKey);
    } catch (error) {
      this.logger.warn(`[Artifacts] Could not load source of ${previous.id}: ${error}`);
      return null;
    }
  }

  private async latestVersion(
    rootId: string,
    owner: { userId: string; organizationId: string },
  ): Promise<number> {
    const rows = await this.drizzle.db
      .select({ latest: max(chatArtifacts.version) })
      .from(chatArtifacts)
      .where(
        and(
          or(eq(chatArtifacts.id, rootId), eq(chatArtifacts.parentId, rootId)),
          eq(chatArtifacts.userId, owner.userId),
          eq(chatArtifacts.organizationId, owner.organizationId),
        ),
      );
    return rows[0]?.latest ?? 1;
  }

  private async insertRow(values: typeof chatArtifacts.$inferInsert): Promise<ChatArtifact> {
    const [row] = await this.drizzle.db.insert(chatArtifacts).values(values).returning();
    return row;
  }

  private docxDirection(language: RtlLanguage | null): { rtl?: boolean; rtlLanguage?: string } {
    return language ? { rtl: true, rtlLanguage: rtlLanguageTag(language) } : {};
  }

  private describeError(
    error: unknown,
    requestSignal: AbortSignal | undefined,
    timeoutSignal: AbortSignal,
  ): string {
    if (error instanceof ArtifactGenerationError) return error.message;
    if (requestSignal?.aborted) return 'Stopped before the file was finished.';
    if (timeoutSignal.aborted) {
      return 'Creating the file took longer than 3 minutes. Ask for a shorter or simpler version.';
    }
    return 'The file could not be created. Try again in a moment.';
  }
}

function normalizeTitle(title: string): string {
  const normalized = title.replace(/\s+/g, ' ').trim().slice(0, ARTIFACT_TITLE_MAX_LENGTH);
  return normalized || 'Untitled';
}

function assertFileSize(bytes: number): void {
  if (bytes > ARTIFACT_MAX_FILE_BYTES) {
    throw new ArtifactGenerationError('The file is larger than the 25 MB limit.');
  }
}
