import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { eq, and, asc } from 'drizzle-orm';
import { VercelAiService, LangfuseService } from '../ai';
import { FileProcessingService } from '../file-processing/file-processing.service';
import { TranscriptStoreService } from '../transcript-store';
import { RedisService } from '../redis';
import { DEFAULT_CHAT_MODEL } from '../common/constants';
import { DrizzleService } from '../database';
import { meetingConversations } from '../database/schema/conversations';
import { GatewayMemoryClient } from '../common';
import {
  QA_SYSTEM_PROMPT,
  type AskQuestionInput,
  type QaStreamEvent,
} from './qa.types';

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

@Injectable()
export class QaService {
  private readonly logger = new Logger(QaService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly langfuse: LangfuseService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly redis: RedisService,
    private readonly drizzle: DrizzleService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly fileProcessing: FileProcessingService,
  ) {}

  private static readonly RATE_LIMIT_WINDOW_SEC = 60;
  private static readonly RATE_LIMIT_MAX_REQUESTS = 10;

  /**
   * Check rate limit for a user (10 requests per minute).
   * Increments the counter when increment=true (for actual QA requests).
   * Use increment=false for read-only status checks (e.g. GET /qa/status).
   */
  async checkRateLimit(
    userId: string,
    options?: { increment?: boolean },
  ): Promise<RateLimitResult> {
    const key = `qa:ratelimit:${userId}`;
    const now = Date.now();
    const windowSec = QaService.RATE_LIMIT_WINDOW_SEC;
    const maxRequests = QaService.RATE_LIMIT_MAX_REQUESTS;
    const increment = options?.increment !== false;

    const countStr = await this.redis.get(key);
    const currentCount = countStr ? parseInt(countStr, 10) : 0;

    // Get remaining TTL for accurate resetAt (handles keys with no expiry from legacy bug)
    let ttlSec = await this.redis.ttl(key);
    if (ttlSec <= 0) {
      ttlSec = windowSec;
    }
    const resetAt = now + ttlSec * 1000;

    if (currentCount >= maxRequests) {
      // Fix stuck keys with no expiry (legacy bug) so user can retry after window
      if (ttlSec <= 0) {
        await this.redis.expire(key, windowSec);
      }
      return {
        allowed: false,
        remaining: 0,
        resetAt,
      };
    }

    if (increment) {
      if (currentCount === 0) {
        await this.redis.set(key, '1', windowSec);
      } else {
        // Always pass TTL to preserve expiry (fixes bug where SET without TTL removed expiry)
        await this.redis.set(key, String(currentCount + 1), ttlSec);
      }
    }

    return {
      allowed: true,
      remaining: maxRequests - currentCount - (increment ? 1 : 0),
      resetAt: increment ? now + windowSec * 1000 : resetAt,
    };
  }

  /**
   * Read-only rate limit status (does not consume the limit).
   * Use for GET /qa/status and similar checks.
   */
  async getRateLimitStatus(userId: string): Promise<RateLimitResult> {
    return this.checkRateLimit(userId, { increment: false });
  }

  /**
   * Stream answer to a question with meeting transcript context
   */
  async *streamAnswer(
    meetingId: string,
    userId: string,
    input: AskQuestionInput,
    organizationId?: string,
  ): AsyncGenerator<QaStreamEvent> {
    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    // Create Langfuse trace
    const trace = this.langfuse.createTrace({
      name: 'qa',
      userId,
      sessionId: `qa_${meetingId}_${userId}`,
      input: { question: input.question, meetingId },
      metadata: { meetingId },
    });

    const transcript = await this.transcriptStore.getTranscriptForAi(meetingId);

    if (!transcript) {
      trace?.update({ output: { error: 'No transcript available' } });
      yield {
        type: 'error',
        error: 'No transcript available for this meeting',
      };
      return;
    }

    this.logger.debug(
      `Q&A request for meeting ${meetingId}: ${transcript.length} chars`,
    );

    // Fetch memory context for cross-meeting intelligence
    let memoryAddendum = '';
    if (organizationId) {
      const memory = await this.gatewayMemory.getMemory({
        userId,
        organizationId,
        intentType: 'qa',
        query: input.question,
        meetingId,
      });
      memoryAddendum = memory.systemPromptAddendum;
    }

    // Get conversation history
    const history = await this.getConversationHistory(meetingId, userId);

    const fileContext = await this.buildFileContext(input.parts);

    // Build system prompt with transcript context
    const systemPrompt = this.buildSystemPromptWithContext(
      transcript,
      input.context,
      memoryAddendum,
      fileContext,
    );

    // Save user message to DB
    await this.saveConversationMessage(
      meetingId,
      userId,
      'user',
      input.question,
    );

    // Build messages array with history
    const messages: Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }> = [
      { role: 'system', content: systemPrompt },
      ...history.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: input.question },
    ];

    // Create generation span
    const generation = trace?.generation({
      name: 'qa-completion',
      model: DEFAULT_CHAT_MODEL,
      input: { question: input.question, historyLength: history.length },
    });

    let fullResponse = '';

    try {
      const generator = this.aiService.streamChatText({
        model: DEFAULT_CHAT_MODEL,
        messages,
        maxOutputTokens: 2048,
      });

      for await (const chunk of generator) {
        fullResponse += chunk;
        yield { type: 'chunk', content: chunk };
      }

      // Save assistant response to DB
      if (fullResponse) {
        await this.saveConversationMessage(
          meetingId,
          userId,
          'assistant',
          fullResponse,
        );
      }

      generation?.end({ output: fullResponse });
      trace?.update({ output: { response: fullResponse } });
      this.langfuse.flush().catch(() => {});

      yield { type: 'done' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`AI streaming error: ${message}`);
      generation?.end({ output: null, statusMessage: message });
      trace?.update({ output: { error: message } });
      this.langfuse.flush().catch(() => {});
      yield { type: 'error', error: 'Failed to generate response' };
    }
  }

  /**
   * Non-streaming answer for simpler use cases
   */
  async getAnswer(
    meetingId: string,
    userId: string,
    input: AskQuestionInput,
    organizationId?: string,
  ): Promise<{ answer: string; meetingId: string }> {
    if (!this.aiService.isAvailable()) {
      throw new ServiceUnavailableException('AI service not configured');
    }

    const transcript = await this.transcriptStore.getTranscriptForAi(meetingId);

    if (!transcript) {
      throw new NotFoundException('No transcript available for this meeting');
    }

    // Fetch memory context
    let memoryAddendum = '';
    if (organizationId) {
      const memory = await this.gatewayMemory.getMemory({
        userId,
        organizationId,
        intentType: 'qa',
        query: input.question,
        meetingId,
      });
      memoryAddendum = memory.systemPromptAddendum;
    }

    // Get conversation history
    const history = await this.getConversationHistory(meetingId, userId);

    const fileContext = await this.buildFileContext(input.parts);

    // Build system prompt with transcript context
    const systemPrompt = this.buildSystemPromptWithContext(
      transcript,
      input.context,
      memoryAddendum,
      fileContext,
    );

    // Save user message to DB
    await this.saveConversationMessage(
      meetingId,
      userId,
      'user',
      input.question,
    );

    // Build messages array with history
    const messages: Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }> = [
      { role: 'system', content: systemPrompt },
      ...history.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: input.question },
    ];

    let fullAnswer = '';
    const generator = this.aiService.streamChatText({
      model: DEFAULT_CHAT_MODEL,
      messages,
    });

    for await (const chunk of generator) {
      fullAnswer += chunk;
    }

    // Save assistant response to DB
    if (fullAnswer) {
      await this.saveConversationMessage(
        meetingId,
        userId,
        'assistant',
        fullAnswer,
      );
    }

    return { answer: fullAnswer, meetingId };
  }

  /**
   * Check if transcript is available for a meeting
   */
  async hasTranscript(meetingId: string): Promise<boolean> {
    return this.transcriptStore.hasTranscript(meetingId);
  }

  /**
   * Get conversation history for a meeting and user
   */
  async getConversationHistory(
    meetingId: string,
    userId: string,
  ): Promise<ConversationMessage[]> {
    const messages = await this.drizzle.db
      .select({
        role: meetingConversations.role,
        content: meetingConversations.content,
      })
      .from(meetingConversations)
      .where(
        and(
          eq(meetingConversations.meetingId, meetingId),
          eq(meetingConversations.userId, userId),
        ),
      )
      .orderBy(asc(meetingConversations.createdAt))
      .limit(20); // Keep last 20 messages for context

    return messages as ConversationMessage[];
  }

  /**
   * Save a conversation message to the database
   */
  private async saveConversationMessage(
    meetingId: string,
    userId: string,
    role: 'user' | 'assistant',
    content: string,
  ): Promise<void> {
    await this.drizzle.db.insert(meetingConversations).values({
      meetingId,
      userId,
      role,
      content,
    });
  }

  /**
   * Build system prompt with transcript context included
   */
  private buildSystemPromptWithContext(
    transcript: string,
    context?: string,
    memoryAddendum?: string,
    fileContext?: string,
  ): string {
    let prompt = QA_SYSTEM_PROMPT;

    if (memoryAddendum) {
      prompt += `\n\n--- ORGANIZATIONAL CONTEXT ---\n${memoryAddendum}`;
    }

    if (context) {
      prompt += `\n\n--- MEETING SUMMARY (quick reference) ---\n${context}`;
    }

    if (fileContext) {
      prompt += `\n\n--- ATTACHED FILES (supplemental) ---\n${fileContext}`;
    }

    prompt += `\n\n--- FULL TRANSCRIPT (primary source of truth) ---\n${transcript}`;

    return prompt;
  }

  private async buildFileContext(
    parts?: Array<
      | { type: 'text'; text: string }
      | { type: 'file'; mediaType: string; url: string; filename?: string }
    >,
  ): Promise<string> {
    if (!parts || parts.length === 0) {
      return '';
    }

    const fileParts = parts.filter(
      (
        part,
      ): part is {
        type: 'file';
        mediaType: string;
        url: string;
        filename?: string;
      } => part.type === 'file',
    );

    if (fileParts.length === 0) {
      return '';
    }

    const extractedSegments: string[] = [];

    for (const part of fileParts) {
      if (!this.fileProcessing.isSupportedFileType(part.mediaType)) {
        this.logger.warn(`Unsupported file type for Q&A: ${part.mediaType}`);
        continue;
      }

      const buffer = this.decodeDataUrl(part.url);
      if (!buffer) {
        this.logger.warn('Failed to decode file data URL for Q&A');
        continue;
      }

      const extracted = await this.fileProcessing.extractText(
        buffer,
        part.mediaType,
        part.filename,
      );

      if (extracted.text && extracted.text.trim()) {
        const label = part.filename ? part.filename : part.mediaType;
        extractedSegments.push(`File: ${label}\n${extracted.text.trim()}`);
      }
    }

    return extractedSegments.join('\n\n');
  }

  private decodeDataUrl(dataUrl: string): Buffer | null {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      return null;
    }

    return Buffer.from(match[2], 'base64');
  }
}
