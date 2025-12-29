import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { VercelAiService } from '../ai';
import { RealtimeTranscriptionService } from '../transcription';
import { RedisService } from '../redis';
import type { LiveTranscriptChunk } from '../transcription/transcription.types';
import {
  QA_SYSTEM_PROMPT,
  type AskQuestionInput,
  type QaContext,
  type QaStreamEvent,
} from './qa.types';

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

@Injectable()
export class QaService {
  private readonly logger = new Logger(QaService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly transcriptionService: RealtimeTranscriptionService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Check rate limit for a user (10 requests per minute)
   */
  async checkRateLimit(userId: string): Promise<RateLimitResult> {
    const key = `qa:ratelimit:${userId}`;
    const now = Date.now();
    const windowMs = 60000; // 1 minute
    const maxRequests = 10;

    // Get current count
    const countStr = await this.redis.get(key);
    const currentCount = countStr ? parseInt(countStr, 10) : 0;

    if (currentCount >= maxRequests) {
      // Check TTL to determine reset time
      return {
        allowed: false,
        remaining: 0,
        resetAt: now + windowMs, // Approximate
      };
    }

    // Increment counter
    if (currentCount === 0) {
      await this.redis.set(key, '1', Math.ceil(windowMs / 1000));
    } else {
      await this.redis.set(key, String(currentCount + 1));
    }

    return {
      allowed: true,
      remaining: maxRequests - currentCount - 1,
      resetAt: now + windowMs,
    };
  }

  /**
   * Stream answer to a question with meeting context
   */
  async *streamAnswer(
    meetingId: string,
    input: AskQuestionInput,
  ): AsyncGenerator<QaStreamEvent> {
    // Check if AI service is available
    if (!this.aiService.isAvailable()) {
      yield {
        type: 'error',
        error: 'AI service not configured',
      };
      return;
    }

    // Retrieve transcript context
    const chunks = await this.transcriptionService.getTranscriptsInTimeWindow(
      meetingId,
      input.contextMinutes,
    );

    if (chunks.length === 0) {
      yield {
        type: 'error',
        error:
          'No transcript available for this meeting in the requested time window',
      };
      return;
    }

    // Build context from transcript chunks
    const context = this.buildContext(meetingId, chunks, input.contextMinutes);
    const formattedTranscript = this.formatTranscriptForAI(chunks);

    this.logger.debug(
      `Q&A request for meeting ${meetingId}: ${chunks.length} chunks, ${input.contextMinutes} min window`,
    );

    // Build AI prompt
    const userPrompt = this.buildUserPrompt(
      input.question,
      formattedTranscript,
      context,
    );

    try {
      // Stream the AI response
      const generator = this.aiService.streamChatText({
        model: 'openrouter/google/gemini-2.0-flash-001',
        provider: 'openrouter',
        messages: [
          { role: 'system', content: QA_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.7,
        max_tokens: 2048,
      });

      for await (const chunk of generator) {
        yield {
          type: 'chunk',
          content: chunk,
        };
      }

      yield { type: 'done' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`AI streaming error: ${message}`);
      yield {
        type: 'error',
        error: 'Failed to generate response',
      };
    }
  }

  /**
   * Non-streaming answer for simpler use cases
   */
  async getAnswer(
    meetingId: string,
    input: AskQuestionInput,
  ): Promise<{ answer: string; context: QaContext }> {
    if (!this.aiService.isAvailable()) {
      throw new ServiceUnavailableException('AI service not configured');
    }

    const chunks = await this.transcriptionService.getTranscriptsInTimeWindow(
      meetingId,
      input.contextMinutes,
    );

    if (chunks.length === 0) {
      throw new NotFoundException(
        'No transcript available for this meeting in the requested time window',
      );
    }

    const context = this.buildContext(meetingId, chunks, input.contextMinutes);
    const formattedTranscript = this.formatTranscriptForAI(chunks);
    const userPrompt = this.buildUserPrompt(
      input.question,
      formattedTranscript,
      context,
    );

    // Collect full response from stream
    let fullAnswer = '';
    const generator = this.aiService.streamChatText({
      model: 'openrouter/google/gemini-2.0-flash-001',
      provider: 'openrouter',
      messages: [
        { role: 'system', content: QA_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.7,
      max_tokens: 2048,
    });

    for await (const chunk of generator) {
      fullAnswer += chunk;
    }

    return { answer: fullAnswer, context };
  }

  private buildContext(
    meetingId: string,
    chunks: LiveTranscriptChunk[],
    contextMinutes: number,
  ): QaContext {
    const speakers = [...new Set(chunks.map((c) => c.speaker))];
    const startTime = Math.min(...chunks.map((c) => c.startTime));
    const endTime = Math.max(...chunks.map((c) => c.endTime));

    return {
      meetingId,
      contextWindow: {
        startTime,
        endTime,
        durationMinutes: contextMinutes,
      },
      transcriptChunkCount: chunks.length,
      speakers,
    };
  }

  private formatTranscriptForAI(chunks: LiveTranscriptChunk[]): string {
    // Sort by timestamp and format
    const sorted = [...chunks].sort((a, b) => a.startTime - b.startTime);

    return sorted
      .map((chunk) => {
        const speaker = this.formatSpeaker(chunk.speaker);
        const time = this.formatTimestamp(chunk.startTime);
        return `[${time}] ${speaker}: ${chunk.text}`;
      })
      .join('\n');
  }

  private formatSpeaker(speaker: 'me' | 'them' | 'unknown'): string {
    switch (speaker) {
      case 'me':
        return 'You';
      case 'them':
        return 'Other participant';
      default:
        return 'Unknown speaker';
    }
  }

  private formatTimestamp(unixSeconds: number): string {
    const date = new Date(unixSeconds * 1000);
    return date.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  private buildUserPrompt(
    question: string,
    transcript: string,
    context: QaContext,
  ): string {
    return `Here is the transcript from the last ${context.contextWindow.durationMinutes} minutes of the meeting:

---TRANSCRIPT START---
${transcript}
---TRANSCRIPT END---

Based on this transcript, please answer the following question:

${question}`;
  }
}
