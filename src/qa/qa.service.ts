import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { VercelAiService } from '../ai';
import { TranscriptStoreService } from '../transcript-store';
import { RedisService } from '../redis';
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

@Injectable()
export class QaService {
  private readonly logger = new Logger(QaService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Check rate limit for a user (10 requests per minute)
   */
  async checkRateLimit(userId: string): Promise<RateLimitResult> {
    const key = `qa:ratelimit:${userId}`;
    const now = Date.now();
    const windowMs = 60000;
    const maxRequests = 10;

    const countStr = await this.redis.get(key);
    const currentCount = countStr ? parseInt(countStr, 10) : 0;

    if (currentCount >= maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        resetAt: now + windowMs,
      };
    }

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
   * Stream answer to a question with meeting transcript context
   */
  async *streamAnswer(
    meetingId: string,
    input: AskQuestionInput,
  ): AsyncGenerator<QaStreamEvent> {
    if (!this.aiService.isAvailable()) {
      yield { type: 'error', error: 'AI service not configured' };
      return;
    }

    const transcript = await this.transcriptStore.getTranscript(meetingId);

    if (!transcript) {
      yield {
        type: 'error',
        error: 'No transcript available for this meeting',
      };
      return;
    }

    this.logger.debug(
      `Q&A request for meeting ${meetingId}: ${transcript.length} chars`,
    );

    const userPrompt = this.buildUserPrompt(
      input.question,
      transcript,
      input.context,
    );

    try {
      const generator = this.aiService.streamChatText({
        model: 'vertex/gemini-2.0-flash',
        messages: [
          { role: 'system', content: QA_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.3,
        maxOutputTokens: 2048,
      });

      for await (const chunk of generator) {
        yield { type: 'chunk', content: chunk };
      }

      yield { type: 'done' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`AI streaming error: ${message}`);
      yield { type: 'error', error: 'Failed to generate response' };
    }
  }

  /**
   * Non-streaming answer for simpler use cases
   */
  async getAnswer(
    meetingId: string,
    input: AskQuestionInput,
  ): Promise<{ answer: string; meetingId: string }> {
    if (!this.aiService.isAvailable()) {
      throw new ServiceUnavailableException('AI service not configured');
    }

    const transcript = await this.transcriptStore.getTranscript(meetingId);

    if (!transcript) {
      throw new NotFoundException('No transcript available for this meeting');
    }

    const userPrompt = this.buildUserPrompt(
      input.question,
      transcript,
      input.context,
    );

    let fullAnswer = '';
    const generator = this.aiService.streamChatText({
      model: 'vertex/gemini-2.0-flash',
      messages: [
        { role: 'system', content: QA_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.5,
    });

    for await (const chunk of generator) {
      fullAnswer += chunk;
    }

    return { answer: fullAnswer, meetingId };
  }

  /**
   * Check if transcript is available for a meeting
   */
  async hasTranscript(meetingId: string): Promise<boolean> {
    return this.transcriptStore.hasTranscript(meetingId);
  }

  private buildUserPrompt(
    question: string,
    transcript: string,
    context?: string,
  ): string {
    let prompt = '';

    if (context) {
      prompt += `Meeting Summary:\n${context}\n\n`;
    }

    prompt += `Meeting Transcript:\n${transcript}\n\nQuestion: ${question}`;

    return prompt;
  }
}
