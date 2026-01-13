import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { streamText, generateText, createGateway, tool, stepCountIs } from 'ai';
import { z } from 'zod';

export interface ChatCompletionRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ToolDefinition {
  description: string;
  parameters: z.ZodType<unknown>;
  execute: (args: unknown) => Promise<unknown>;
}

export interface ChatWithToolsRequest extends ChatCompletionRequest {
  tools: Record<string, ToolDefinition>;
  maxSteps?: number;
}

export interface StreamEvent {
  type: 'chunk' | 'tool_call' | 'tool_result' | 'done' | 'error';
  content?: string;
  toolCall?: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  };
  toolResult?: {
    id: string;
    name: string;
    result: unknown;
  };
  error?: string;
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

  /**
   * Stream chat with tool support - AI decides when to use tools
   */
  async *streamChatWithTools(
    request: ChatWithToolsRequest,
  ): AsyncGenerator<StreamEvent> {
    if (!this.gateway) {
      yield { type: 'error', error: 'AI Gateway not configured' };
      return;
    }

    this.logger.debug(
      `Streaming chat with tools: model=${request.model}, tools=${Object.keys(request.tools).join(', ')}`,
    );

    const model = this.gateway.languageModel(request.model);

    // Build tools object for streamText
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aiTools: Record<string, any> = {};
    for (const [name, def] of Object.entries(request.tools)) {
      const toolDef = def;
      aiTools[name] = {
        description: toolDef.description,
        parameters: toolDef.parameters,
        execute: async (args: unknown) => {
          this.logger.debug(`Executing tool: ${name}`);
          return toolDef.execute(args);
        },
      };
    }

    try {
      const result = streamText({
        model,
        messages: request.messages,
        tools: aiTools,
        stopWhen: stepCountIs(request.maxSteps ?? 3),
        temperature: request.temperature ?? 0.7,
      });

      // Stream the response with tool call/result events
      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'tool-call':
            yield {
              type: 'tool_call',
              toolCall: {
                id: part.toolCallId,
                name: part.toolName,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                arguments: (part as any).input ?? {},
              },
            };
            break;

          case 'tool-result':
            yield {
              type: 'tool_result',
              toolResult: {
                id: part.toolCallId,
                name: part.toolName,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                result: (part as any).output,
              },
            };
            break;

          case 'text-delta':
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const text = (part as any).text || (part as any).textDelta;
            if (text) {
              yield { type: 'chunk', content: text };
            }
            break;

          case 'error':
            yield { type: 'error', error: String(part.error) };
            break;
        }
      }

      yield { type: 'done' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Stream with tools error: ${message}`);
      yield { type: 'error', error: message };
    }
  }
}
