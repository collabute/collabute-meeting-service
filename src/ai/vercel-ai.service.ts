import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface ChatCompletionRequest {
  model: string;
  provider?: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  max_tokens?: number;
}

interface StreamChunkChoice {
  delta?: { content?: string };
  message?: { content?: string };
}

interface StreamChunk {
  choices?: StreamChunkChoice[];
}

function isStreamChunk(data: unknown): data is StreamChunk {
  return typeof data === 'object' && data !== null;
}

@Injectable()
export class VercelAiService {
  private readonly logger = new Logger(VercelAiService.name);
  private readonly gatewayUrl: string;
  private readonly apiKey: string;

  constructor(private readonly configService: ConfigService) {
    this.gatewayUrl = this.configService.get<string>(
      'VERCEL_AI_GATEWAY_URL',
      'https://gateway.vercel.ai/v1',
    );
    this.apiKey = this.configService.get<string>('VERCEL_AI_GATEWAY_KEY', '');

    if (!this.apiKey) {
      this.logger.warn(
        'VERCEL_AI_GATEWAY_KEY not configured - AI features disabled',
      );
    }
  }

  isAvailable(): boolean {
    return this.apiKey.length > 0;
  }

  async streamChat(
    request: ChatCompletionRequest,
  ): Promise<ReadableStream<Uint8Array>> {
    if (!this.isAvailable()) {
      throw new Error('Vercel AI Gateway not configured');
    }

    this.logger.debug(
      `Streaming chat request: model=${request.model}, provider=${request.provider}`,
    );

    const response = await fetch(`${this.gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: request.model,
        provider: request.provider,
        messages: request.messages,
        stream: true,
        temperature: request.temperature ?? 0.7,
        max_tokens: request.max_tokens ?? 4096,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error(
        `Vercel AI Gateway error: ${response.status} ${response.statusText}`,
        errorText,
      );
      throw new Error(`AI Gateway error: ${response.statusText}`);
    }

    const body = response.body;
    if (!body) {
      throw new Error('Response body is null');
    }

    return body;
  }

  async *streamChatText(
    request: ChatCompletionRequest,
  ): AsyncGenerator<string> {
    const stream = await this.streamChat(request);

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.trim() === '' || line === 'data: [DONE]') {
          continue;
        }

        if (line.startsWith('data: ')) {
          try {
            const parsed: unknown = JSON.parse(line.slice(6));
            if (isStreamChunk(parsed)) {
              const content =
                parsed.choices?.[0]?.delta?.content ||
                parsed.choices?.[0]?.message?.content;

              if (content) {
                yield content;
              }
            }
          } catch {
            // Skip invalid JSON
          }
        }
      }
    }
  }
}
