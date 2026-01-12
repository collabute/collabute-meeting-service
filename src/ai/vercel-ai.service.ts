import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { streamText, generateText, createGateway } from 'ai';

export interface ChatCompletionRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxOutputTokens?: number;
}

@Injectable()
export class VercelAiService {
  private readonly logger = new Logger(VercelAiService.name);
  private readonly apiKey: string;
  private readonly gateway: ReturnType<typeof createGateway> | null;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('AI_GATEWAY_API_KEY', '');

    if (!this.apiKey) {
      this.logger.warn(
        'AI_GATEWAY_API_KEY not configured - AI features disabled',
      );
      this.gateway = null;
    } else {
      this.gateway = createGateway({
        apiKey: this.apiKey,
      });
    }
  }

  isAvailable(): boolean {
    return this.gateway !== null;
  }

  /**
   * Stream chat completion using AI SDK streamText
   * Model format: "provider/model" (e.g., "google-vertex/gemini-2.0-flash")
   */
  async *streamChatText(
    request: ChatCompletionRequest,
  ): AsyncGenerator<string> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }

    this.logger.debug(`Streaming chat request: model=${request.model}`);

    const model = this.gateway.languageModel(request.model);

    const { textStream } = streamText({
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.7,
    });

    for await (const chunk of textStream) {
      yield chunk;
    }
  }

  /**
   * Generate complete text response using AI SDK generateText
   * Model format: "provider/model" (e.g., "google-vertex/gemini-2.0-flash")
   */
  async generateChatText(request: ChatCompletionRequest): Promise<string> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }

    this.logger.debug(`Generating chat response: model=${request.model}`);

    const model = this.gateway.languageModel(request.model);

    const { text } = await generateText({
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.7,
    });

    return text;
  }
}
