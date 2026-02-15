import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  streamText,
  generateText,
  createGateway,
  stepCountIs,
  type ModelMessage,
} from 'ai';
import { z } from 'zod';

// Content part types for multimodal messages
export type TextContentPart = { type: 'text'; text: string };
export type ImageContentPart = { type: 'image'; image: string };
export type FileContentPart = { type: 'file'; data: string; mediaType: string };
export type ContentPart = TextContentPart | ImageContentPart | FileContentPart;

// Message content can be string (text-only) or array of parts (multimodal)
export type MessageContent = string | ContentPart[];

export interface ChatCompletionRequest {
  model: string;
  messages: Array<{
    role: 'system' | 'user' | 'assistant';
    content: MessageContent;
  }>;
  maxOutputTokens?: number;
  system?: string;
  providerOptions?: {
    gateway?: {
      only?: string[];
      order?: string[];
    };
  };
}

export interface ToolDefinition {
  description: string;
  inputSchema: z.ZodType<unknown>;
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

  getGateway(): ReturnType<typeof createGateway> | null {
    return this.gateway;
  }

  /**
   * Stream chat completion using AI SDK streamText
   * Model format: "provider/model" (e.g., "fireworks/kimi-k2.5")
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
      // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
      messages: request.messages as ModelMessage[],
      providerOptions: request.providerOptions,
    });

    for await (const chunk of textStream) {
      yield chunk;
    }
  }

  /**
   * Generate complete text response using AI SDK generateText
   * Model format: "provider/model" (e.g., "fireworks/kimi-k2.5")
   */
  async generateChatText(request: ChatCompletionRequest): Promise<string> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }

    this.logger.debug(`Generating chat response: model=${request.model}`);

    const model = this.gateway.languageModel(request.model);

    const { text } = await generateText({
      model,
      // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
      messages: request.messages as ModelMessage[],
      providerOptions: request.providerOptions,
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
        inputSchema: toolDef.inputSchema,
        execute: async (args: unknown) => {
          this.logger.debug(
            `Executing tool: ${name}, args: ${JSON.stringify(args)}`,
          );
          return toolDef.execute(args);
        },
      };
    }

    try {
      const result = streamText({
        model,
        // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
        messages: request.messages as ModelMessage[],
        system: request.system,
        tools: aiTools,
        stopWhen: stepCountIs(request.maxSteps ?? 3),
      });

      // Stream fullStream events using AI SDK v6 TextStreamPart types
      let eventCount = 0;
      for await (const part of result.fullStream) {
        eventCount++;
        this.logger.log(`fullStream event #${eventCount}: type=${part.type}`);

        switch (part.type) {
          case 'text-delta':
            if (part.text) {
              yield { type: 'chunk', content: part.text };
            }
            break;

          case 'tool-call':
            this.logger.debug(
              `Tool call: ${part.toolName}, input=${JSON.stringify(part.input)}`,
            );
            yield {
              type: 'tool_call',
              toolCall: {
                id: part.toolCallId,
                name: part.toolName,
                arguments: (part.input as Record<string, unknown>) ?? {},
              },
            };
            break;

          case 'tool-result':
            yield {
              type: 'tool_result',
              toolResult: {
                id: part.toolCallId,
                name: part.toolName,
                result: part.output,
              },
            };
            break;

          case 'tool-error':
            this.logger.error(
              `Tool error: ${part.toolName} - ${String(part.error)}`,
            );
            yield {
              type: 'tool_result',
              toolResult: {
                id: part.toolCallId,
                name: part.toolName,
                result: { error: String(part.error) },
              },
            };
            break;

          case 'reasoning-start':
          case 'reasoning-delta':
          case 'reasoning-end':
            this.logger.debug(`Reasoning event: ${part.type}`);
            break;

          case 'error':
            this.logger.error(`Stream error event: ${JSON.stringify(part)}`);
            yield { type: 'error', error: String(part.error) };
            break;

          case 'start':
          case 'start-step':
          case 'text-start':
          case 'text-end':
          case 'finish-step':
          case 'finish':
          case 'source':
          case 'file':
          case 'tool-input-start':
          case 'tool-input-delta':
          case 'tool-input-end':
          case 'tool-approval-request':
          case 'tool-output-denied':
          case 'raw':
            break;

          default:
            this.logger.warn(
              `Unknown fullStream event: type=${(part as { type: string }).type}`,
            );
            break;
        }
      }

      this.logger.log(`fullStream completed: ${eventCount} events total`);
      yield { type: 'done' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      const stack = error instanceof Error ? error.stack : '';
      this.logger.error(`Stream with tools error: ${message}`);
      this.logger.error(`Stream error stack: ${stack}`);
      yield { type: 'error', error: message };
    }
  }
}
