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
import { DEFAULT_CHAT_MODEL } from '../common/constants';
import { DrizzleService } from '../database';
import { meetingConversations } from '../database/schema/conversations';
import { GatewayMemoryClient } from '../common';
import { ChatService } from '../chat/chat.service';
import {
  QA_SYSTEM_PROMPT,
  type AskQuestionInput,
  type QaStreamEvent,
} from './qa.types';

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
    private readonly drizzle: DrizzleService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly fileProcessing: FileProcessingService,
    private readonly chatService: ChatService,
  ) {}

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
      const userContext = {
        userId,
        userName: null as string | null,
        userEmail: '',
        organizationId: organizationId ?? '',
        organizationName: null as string | null,
      };

      const tools =
        organizationId && userContext.organizationId
          ? this.chatService.getTaskMutationTools(userContext)
          : {};

      const hasTools = Object.keys(tools).length > 0;

      if (hasTools) {
        const generator = this.aiService.streamChatWithTools({
          model: DEFAULT_CHAT_MODEL,
          messages: messages.slice(1), // Skip system - passed separately
          system: messages[0].content,
          tools,
          maxOutputTokens: 2048,
          maxSteps: 3,
        });

        for await (const event of generator) {
          if (event.type === 'chunk' && event.content) {
            fullResponse += event.content;
            yield { type: 'chunk', content: event.content };
          } else if (event.type === 'tool_call' && event.toolCall) {
            yield {
              type: 'tool_call',
              toolCall: event.toolCall,
            };
          } else if (event.type === 'tool_result' && event.toolResult) {
            yield {
              type: 'tool_result',
              toolResult: event.toolResult,
            };
          } else if (event.type === 'done') {
            break;
          } else if (event.type === 'error') {
            yield { type: 'error', error: event.error };
            return;
          }
        }
      } else {
        const generator = this.aiService.streamChatText({
          model: DEFAULT_CHAT_MODEL,
          messages,
          maxOutputTokens: 2048,
        });

        for await (const chunk of generator) {
          fullResponse += chunk;
          yield { type: 'chunk', content: chunk };
        }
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
   * Get conversation history for a meeting and user (for LLM context)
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
   * Get messages for a meeting and user (for client display, includes createdAt)
   */
  async getMessages(
    meetingId: string,
    userId: string,
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string; createdAt: string }>> {
    const rows = await this.drizzle.db
      .select({
        role: meetingConversations.role,
        content: meetingConversations.content,
        createdAt: meetingConversations.createdAt,
      })
      .from(meetingConversations)
      .where(
        and(
          eq(meetingConversations.meetingId, meetingId),
          eq(meetingConversations.userId, userId),
        ),
      )
      .orderBy(asc(meetingConversations.createdAt))
      .limit(100);

    return rows.map((r) => ({
      role: r.role as 'user' | 'assistant',
      content: r.content,
      createdAt: r.createdAt.toISOString(),
    }));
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
