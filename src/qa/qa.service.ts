import { chatTurnReasoningEffort } from '../ai/openrouter-provider';
import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { eq, and, asc } from 'drizzle-orm';
import { VercelAiService, PosthogAnalyticsService, type LlmAnalyticsContext } from '../ai';
import { FileProcessingService } from '../file-processing/file-processing.service';
import { TranscriptStoreService } from '../transcript-store';
import { DEFAULT_CHAT_MODEL } from '../common/constants';
import {
  DrizzleService,
  meetingSummaries,
  transcriptionSegments,
  transcriptions,
} from '../database';
import { meetingConversations } from '../database/schema/conversations';
import { GatewayMemoryClient } from '../common';
import { ChatService } from '../chat/chat.service';
import { getToolProgressLabel } from '../chat/chat-progress-steps';
import type { StreamStepInfo } from '../chat/chat.types';
import {
  FOLLOW_UP_SUGGESTIONS_MODEL,
  generateFollowUpSuggestions,
} from '../chat/follow-up-suggestions';
import {
  QA_SYSTEM_PROMPT,
  type AskQuestionInput,
  type MeetingRetrievalEvidenceInput,
  type MeetingRetrievalEvidenceResponse,
  type RetrievalItemV1,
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
    private readonly analytics: PosthogAnalyticsService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly drizzle: DrizzleService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly fileProcessing: FileProcessingService,
    private readonly chatService: ChatService,
  ) {}

  private buildMeetingDetailsAnalyticsContext(
    meetingId: string,
    userId: string,
    organizationId?: string,
    userEmail?: string,
    properties?: Record<string, unknown>,
  ): LlmAnalyticsContext {
    return {
      distinctId: userId,
      traceId: `meeting_${meetingId}_qa`,
      groups: organizationId ? { organization: organizationId } : undefined,
      properties: {
        aiSurface: 'meeting-details-qa',
        meetingId,
        userEmail: userEmail ?? '',
        ...properties,
      },
    };
  }

  private createProgressStep(
    id: string,
    key: string,
    label: string,
    status: StreamStepInfo['status'],
    source: StreamStepInfo['source'],
    detail?: string,
    toolCallId?: string,
  ): QaStreamEvent {
    return {
      type: 'step',
      step: { id, key, label, status, source, detail, toolCallId },
    };
  }

  /**
   * Stream answer to a question with meeting transcript context
   */
  async *streamAnswer(
    meetingId: string,
    userId: string,
    input: AskQuestionInput,
    organizationId?: string,
    userEmail?: string,
  ): AsyncGenerator<QaStreamEvent> {
    const requestStartedAt = Date.now();

    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    const questionText = input.question?.trim() || '';

    if (input.selection) {
      if (!organizationId) {
        yield {
          type: 'error',
          error: 'Selection resume requires organization context.',
        };
        return;
      }

      const userContext = {
        userId,
        userName: null as string | null,
        userEmail: userEmail ?? '',
        organizationId,
        organizationName: null as string | null,
      };

      for await (const event of this.chatService.streamChat(
        {
          message: questionText || 'Selected option',
          meetingId,
          selection: input.selection,
        },
        userContext,
      )) {
        if (event.type === 'step' && event.step) {
          yield { type: 'step', step: event.step };
        } else if (event.type === 'tool_call' && event.toolCall) {
          yield { type: 'tool_call', toolCall: event.toolCall };
        } else if (event.type === 'tool_result' && event.toolResult) {
          yield {
            type: 'tool_result',
            toolResult: {
              id: event.toolResult.id,
              name: event.toolResult.name ?? 'unknown',
              result: event.toolResult.result,
            },
          };
        } else if (event.type === 'chunk') {
          yield { type: 'chunk', content: event.content };
        } else if (event.type === 'reasoning' && event.content) {
          yield { type: 'reasoning', content: event.content };
        } else if (event.type === 'error') {
          yield { type: 'error', error: event.error };
        } else if (event.type === 'follow_up_suggestions') {
          yield {
            type: 'follow_up_suggestions',
            suggestions: event.suggestions ?? [],
          };
        } else if (event.type === 'done') {
          yield { type: 'done' };
        }
      }
      return;
    }

    // Create PostHog trace
    const trace = this.analytics.createTrace({
      name: 'qa',
      userId,
      sessionId: `qa_${meetingId}_${userId}`,
      input: { question: questionText, meetingId },
      metadata: { meetingId },
    });

    yield this.createProgressStep(
      'load_transcript',
      'load_transcript',
      'Loading meeting transcript',
      'started',
      'system',
    );
    const transcript = await this.transcriptStore.getTranscriptForAi(meetingId);

    if (!transcript) {
      trace?.update({ output: { error: 'No transcript available' } });
      yield this.createProgressStep(
        'load_transcript',
        'load_transcript',
        'Loading meeting transcript',
        'error',
        'system',
        'No transcript available for this meeting',
      );
      yield {
        type: 'error',
        error: 'No transcript available for this meeting',
      };
      return;
    }
    yield this.createProgressStep(
      'load_transcript',
      'load_transcript',
      'Loading meeting transcript',
      'complete',
      'system',
    );

    this.logger.debug(`Q&A request for meeting ${meetingId}: ${transcript.length} chars`);

    yield this.createProgressStep(
      'load_history',
      'load_history',
      'Loading conversation history',
      'started',
      'system',
    );
    const history = await this.getConversationHistory(meetingId, userId);
    yield this.createProgressStep(
      'load_history',
      'load_history',
      'Loading conversation history',
      'complete',
      'system',
      `${history.length} messages loaded`,
    );

    if (input.parts?.length) {
      yield this.createProgressStep(
        'process_attachments',
        'process_attachments',
        'Reading attachments',
        'started',
        'system',
      );
    }
    const fileContext = await this.buildFileContext(input.parts);
    if (input.parts?.length) {
      yield this.createProgressStep(
        'process_attachments',
        'process_attachments',
        'Reading attachments',
        'complete',
        'system',
      );
    }

    // Build system prompt with transcript context
    const systemPrompt = this.buildSystemPromptWithContext(
      transcript,
      input.context,
      undefined,
      fileContext,
      await this.loadUserGuidanceSections(meetingId, userId, organizationId, userEmail),
    );

    // Save user message to DB
    await this.saveConversationMessage(meetingId, userId, 'user', questionText);

    // Build messages array with history
    const messages: Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }> = [
      { role: 'system', content: systemPrompt },
      ...history.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: questionText },
    ];

    // Create generation span
    const generation = trace?.generation({
      name: 'qa-completion',
      model: DEFAULT_CHAT_MODEL,
      input: { question: questionText, historyLength: history.length },
    });

    let fullResponse = '';
    let timeToFirstChunkMs: number | null = null;
    const llmStartedAt = Date.now();

    try {
      const userContext = {
        userId,
        userName: null as string | null,
        userEmail: userEmail ?? '',
        organizationId: organizationId ?? '',
        organizationName: null as string | null,
        role: 'member',
        permissions: [],
      };

      const tools =
        organizationId && userContext.organizationId
          ? await this.chatService.getTaskMutationTools(userContext, { meetingId })
          : {};

      const hasTools = Object.keys(tools).length > 0;

      yield this.createProgressStep(
        'generate_answer',
        'generate_answer',
        'Generating answer',
        'started',
        'model',
      );

      if (hasTools) {
        const generator = this.aiService.streamChatWithTools({
          model: DEFAULT_CHAT_MODEL,
          messages: messages.slice(1), // Skip system - passed separately
          instructions: messages[0].content,
          tools,
          maxOutputTokens: 2048,
          // A lookup is usually search, then read or enrich, then answer.
          maxSteps: 5,
          // Answer without extended thinking, like Home chat.
          providerOptions: { openrouter: { reasoning: { effort: chatTurnReasoningEffort() } } },
          analytics: this.buildMeetingDetailsAnalyticsContext(
            meetingId,
            userId,
            organizationId,
            userEmail,
            {
              mode: 'stream',
              hasTools: true,
              historyLength: history.length,
            },
          ),
        });

        for await (const event of generator) {
          if (event.type === 'chunk' && event.content) {
            if (timeToFirstChunkMs === null) {
              timeToFirstChunkMs = Date.now() - requestStartedAt;
            }
            fullResponse += event.content;
            yield { type: 'chunk', content: event.content };
          } else if (event.type === 'reasoning' && event.content) {
            yield { type: 'reasoning', content: event.content };
          } else if (event.type === 'tool_call' && event.toolCall) {
            yield this.createProgressStep(
              `tool-${event.toolCall.id}`,
              event.toolCall.name,
              event.toolCall.name === 'fetchWorkspaceContext'
                ? 'Loading workspace context'
                : getToolProgressLabel(this.chatService, event.toolCall.name),
              'started',
              event.toolCall.name === 'fetchWorkspaceContext' ? 'context' : 'tool',
              undefined,
              event.toolCall.id,
            );
            yield {
              type: 'tool_call',
              toolCall: event.toolCall,
            };
          } else if (event.type === 'tool_result' && event.toolResult) {
            const resultRecord = event.toolResult.result as Record<string, unknown>;
            yield this.createProgressStep(
              `tool-${event.toolResult.id}`,
              event.toolResult.name,
              event.toolResult.name === 'fetchWorkspaceContext'
                ? 'Loading workspace context'
                : getToolProgressLabel(this.chatService, event.toolResult.name),
              resultRecord?.error ? 'error' : 'complete',
              event.toolResult.name === 'fetchWorkspaceContext' ? 'context' : 'tool',
              typeof resultRecord?.error === 'string' ? resultRecord.error : undefined,
              event.toolResult.id,
            );
            yield {
              type: 'tool_result',
              toolResult: {
                ...event.toolResult,
                result: this.chatService.buildUiToolResult(
                  event.toolResult.name,
                  event.toolResult.result,
                ),
              },
            };
          } else if (event.type === 'done') {
            break;
          } else if (event.type === 'error') {
            generation?.end({ output: null, statusMessage: event.error });
            yield this.createProgressStep(
              'generate_answer',
              'generate_answer',
              'Generating answer',
              'error',
              'model',
              event.error,
            );
            trace?.update({
              output: {
                error: event.error,
                totalDurationMs: Date.now() - requestStartedAt,
                llmStartDelayMs: llmStartedAt - requestStartedAt,
                timeToFirstChunkMs,
              },
            });
            trace?.end(event.error);
            this.analytics.flush().catch(() => {});
            this.aiService.flushLlmAnalytics().catch(() => {});
            yield { type: 'error', error: event.error };
            return;
          }
        }
      } else {
        const generator = this.aiService.streamChatTextEvents({
          model: DEFAULT_CHAT_MODEL,
          messages,
          maxOutputTokens: 2048,
          providerOptions: { openrouter: { reasoning: { effort: chatTurnReasoningEffort() } } },
          analytics: this.buildMeetingDetailsAnalyticsContext(
            meetingId,
            userId,
            organizationId,
            userEmail,
            {
              mode: 'stream',
              hasTools: false,
              historyLength: history.length,
            },
          ),
        });

        for await (const event of generator) {
          if (event.type === 'reasoning') {
            yield { type: 'reasoning', content: event.content };
            continue;
          }
          if (timeToFirstChunkMs === null) {
            timeToFirstChunkMs = Date.now() - requestStartedAt;
          }
          fullResponse += event.content;
          yield { type: 'chunk', content: event.content };
        }
      }

      // Save assistant response to DB
      if (fullResponse) {
        await this.saveConversationMessage(meetingId, userId, 'assistant', fullResponse);
      }

      const totalDurationMs = Date.now() - requestStartedAt;
      generation?.end({ output: fullResponse });
      yield this.createProgressStep(
        'generate_answer',
        'generate_answer',
        'Generating answer',
        'complete',
        'model',
      );
      trace?.update({
        output: {
          response: fullResponse,
          totalDurationMs,
          llmStartDelayMs: llmStartedAt - requestStartedAt,
          timeToFirstChunkMs,
        },
      });
      trace?.end();
      this.analytics.flush().catch(() => {});
      this.aiService.flushLlmAnalytics().catch(() => {});

      const followUps = await generateFollowUpSuggestions({
        assistantReply: fullResponse,
        userMessage: questionText,
        model: this.aiService.getLanguageModel(
          FOLLOW_UP_SUGGESTIONS_MODEL,
          this.buildMeetingDetailsAnalyticsContext(
            meetingId,
            userId,
            organizationId,
            userEmail,
            { aiSurface: 'meeting-details-follow-ups' },
          ),
        ),
        onError: (error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(
            `Meeting follow-up suggestion generation failed: ${message}`,
          );
        },
      });
      if (followUps.length > 0) {
        yield { type: 'follow_up_suggestions', suggestions: followUps };
      }

      yield { type: 'done' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`AI streaming error: ${message}`);
      generation?.end({ output: null, statusMessage: message });
      yield this.createProgressStep(
        'generate_answer',
        'generate_answer',
        'Generating answer',
        'error',
        'model',
        message,
      );
      trace?.update({
        output: {
          error: message,
          totalDurationMs: Date.now() - requestStartedAt,
          llmStartDelayMs: llmStartedAt - requestStartedAt,
          timeToFirstChunkMs,
        },
      });
      trace?.end(message);
      this.analytics.flush().catch(() => {});
      this.aiService.flushLlmAnalytics().catch(() => {});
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
    userEmail?: string,
  ): Promise<{ answer: string; meetingId: string }> {
    if (!this.aiService.isAvailable()) {
      throw new ServiceUnavailableException('AI service not configured');
    }

    const questionText = input.question?.trim() || '';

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
        query: questionText,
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
      await this.loadUserGuidanceSections(meetingId, userId, organizationId, userEmail),
    );

    // Save user message to DB
    await this.saveConversationMessage(meetingId, userId, 'user', questionText);

    // Build messages array with history
    const messages: Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }> = [
      { role: 'system', content: systemPrompt },
      ...history.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: questionText },
    ];

    let fullAnswer = '';
    const generator = this.aiService.streamChatText({
      model: DEFAULT_CHAT_MODEL,
      messages,
      analytics: this.buildMeetingDetailsAnalyticsContext(
        meetingId,
        userId,
        organizationId,
        userEmail,
        {
          mode: 'non_stream',
          historyLength: history.length,
        },
      ),
    });

    for await (const chunk of generator) {
      fullAnswer += chunk;
    }

    // Save assistant response to DB
    if (fullAnswer) {
      await this.saveConversationMessage(meetingId, userId, 'assistant', fullAnswer);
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
  async getConversationHistory(meetingId: string, userId: string): Promise<ConversationMessage[]> {
    const messages = await this.drizzle.db
      .select({
        role: meetingConversations.role,
        content: meetingConversations.content,
      })
      .from(meetingConversations)
      .where(
        and(eq(meetingConversations.meetingId, meetingId), eq(meetingConversations.userId, userId)),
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
        and(eq(meetingConversations.meetingId, meetingId), eq(meetingConversations.userId, userId)),
      )
      .orderBy(asc(meetingConversations.createdAt))
      .limit(100);

    return rows.map((r) => ({
      role: r.role as 'user' | 'assistant',
      content: r.content,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async getMeetingRetrievalEvidence(
    meetingId: string,
    input: MeetingRetrievalEvidenceInput,
  ): Promise<MeetingRetrievalEvidenceResponse> {
    const startedAt = Date.now();
    const topK = input.topK ?? 12;
    const query = input.query.trim();
    const queryTokens = this.tokenizeQuery(query);

    const rawSegments = await this.drizzle.db
      .select({
        id: transcriptionSegments.id,
        text: transcriptionSegments.text,
        startTime: transcriptionSegments.startTime,
        endTime: transcriptionSegments.endTime,
      })
      .from(transcriptionSegments)
      .innerJoin(transcriptions, eq(transcriptionSegments.transcriptionId, transcriptions.id))
      .where(eq(transcriptions.meetingId, meetingId))
      .orderBy(asc(transcriptionSegments.startTime))
      .limit(400);

    const transcriptItems = rawSegments
      .map((segment) => {
        const score = this.lexicalScore(segment.text, queryTokens);
        return {
          id: segment.id,
          type: 'meeting' as const,
          text: segment.text,
          score,
          source: 'meeting_transcript' as const,
          timestamp: `${segment.startTime ?? 0}`,
          metadata: {
            startTime: segment.startTime,
            endTime: segment.endTime,
            meetingId,
          },
        };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(topK, 8));

    const [summaryRow] = await this.drizzle.db
      .select({ summary: meetingSummaries.summary })
      .from(meetingSummaries)
      .innerJoin(transcriptions, eq(meetingSummaries.transcriptionId, transcriptions.id))
      .where(eq(transcriptions.meetingId, meetingId))
      .limit(1);

    const decisionCandidates = this.extractDecisionCandidates(summaryRow?.summary ?? '');
    const decisionItems = decisionCandidates
      .map((decision, index) => ({
        id: `decision_${meetingId}_${index}`,
        type: 'decision' as const,
        text: decision,
        score: this.lexicalScore(decision, queryTokens) || 0.52,
        source: 'meeting_transcript' as const,
        metadata: {
          source: 'meeting_summary',
          meetingId,
        },
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(4, Math.floor(topK / 2)));

    const merged = this.dedupeRetrievalItems([...decisionItems, ...transcriptItems]).slice(0, topK);

    const traces = merged.map((item) => ({
      nodeId: item.id,
      relationPath:
        item.type === 'decision'
          ? ['MEETING', 'HAS_DECISION', 'DECISION']
          : ['MEETING', 'HAS_TRANSCRIPT_SEGMENT', 'SEGMENT'],
      whySelected:
        item.type === 'decision'
          ? 'Decision candidate extracted from meeting summary'
          : 'Transcript snippet ranked by lexical overlap',
    }));

    const maxScore = merged.length ? Math.max(...merged.map((i) => i.score)) : 0;

    return {
      mode: 'memory_first',
      contextScope: 'meeting',
      query,
      meetingId,
      memory: {
        items: merged,
        traces,
        maxScore,
      },
      fallback: {
        used: merged.length === 0,
        reason: merged.length === 0 ? 'no_memory_items' : undefined,
        items: [],
      },
      diagnostics: {
        latencyMs: Date.now() - startedAt,
        transcriptSnippetCount: transcriptItems.length,
        decisionCount: decisionItems.length,
      },
    };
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

  /** The user's private pre-meeting goal and their folder instructions for this meeting. */
  private async loadUserGuidanceSections(
    meetingId: string,
    userId: string,
    organizationId?: string,
    userEmail?: string,
  ): Promise<string | null> {
    const [prepGoal, folderInstructions] = await Promise.all([
      this.loadPrepGoalSection(meetingId, userId, organizationId, userEmail),
      this.chatService.buildFolderInstructionsPromptSection(
        {
          userId,
          userName: null,
          userEmail: userEmail ?? '',
          organizationId: organizationId ?? '',
          organizationName: null,
        },
        { meetingId },
        `meeting_${meetingId}_qa`,
      ),
    ]);
    return [prepGoal, folderInstructions].filter(Boolean).join('\n\n') || null;
  }

  private async loadPrepGoalSection(
    meetingId: string,
    userId: string,
    organizationId?: string,
    userEmail?: string,
  ): Promise<string | null> {
    if (!organizationId) return null;
    return this.chatService.buildPrepGoalPromptSection(
      {
        userId,
        userName: null,
        userEmail: userEmail ?? '',
        organizationId,
        organizationName: null,
      },
      meetingId,
      `meeting_${meetingId}_qa`,
    );
  }

  /**
   * Build system prompt with transcript context included
   */
  private buildSystemPromptWithContext(
    transcript: string,
    context?: string,
    memoryAddendum?: string,
    fileContext?: string,
    prepGoalSection?: string | null,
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

    if (prepGoalSection) {
      prompt += `\n\n${prepGoalSection}`;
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

  private tokenizeQuery(query: string): string[] {
    return query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 3);
  }

  private lexicalScore(text: string, queryTokens: string[]): number {
    if (queryTokens.length === 0) {
      return 0;
    }
    const haystack = text.toLowerCase();
    const matches = queryTokens.filter((token) => haystack.includes(token)).length;
    return Number((matches / queryTokens.length).toFixed(4));
  }

  private extractDecisionCandidates(summary: string): string[] {
    if (!summary.trim()) {
      return [];
    }

    const lines = summary
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const decisionLike = lines.filter((line) => {
      const value = line.toLowerCase();
      return (
        value.includes('decision') ||
        value.includes('decided') ||
        value.includes('agreed') ||
        value.includes('approved') ||
        value.includes('we will')
      );
    });

    return decisionLike
      .map((line) => line.replace(/^[-*]\s*/, '').trim())
      .filter((line) => line.length > 5);
  }

  private dedupeRetrievalItems(items: RetrievalItemV1[]): RetrievalItemV1[] {
    const seen = new Map<string, RetrievalItemV1>();
    for (const item of items) {
      const key = `${item.type}:${item.text.toLowerCase().slice(0, 120)}`;
      const existing = seen.get(key);
      if (!existing || item.score > existing.score) {
        seen.set(key, item);
      }
    }
    return Array.from(seen.values()).sort((a, b) => b.score - a.score);
  }
}
