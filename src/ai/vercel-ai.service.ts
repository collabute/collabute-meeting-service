import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inspect } from 'node:util';
import { streamText, generateText, createGateway, stepCountIs, type ModelMessage } from 'ai';
import { withTracing } from '@posthog/ai';
import { PostHog } from 'posthog-node';
import { z } from 'zod';
import { redactPiiInUnknown } from '../chat/pii-redact';

// Content part types for multimodal messages
export type TextContentPart = { type: 'text'; text: string };
export type ImageContentPart = { type: 'image'; image: string };
export type FileContentPart = { type: 'file'; data: string; mediaType: string };
export type ContentPart = TextContentPart | ImageContentPart | FileContentPart;
export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue | undefined };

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
  analytics?: LlmAnalyticsContext;
  providerOptions?: Record<string, JsonObject>;
}

export interface ToolDefinition {
  description: string;
  inputSchema: z.ZodType<unknown>;
  execute: (args: unknown) => Promise<unknown>;
}

export interface LlmAnalyticsContext {
  distinctId?: string;
  traceId?: string;
  properties?: Record<string, unknown>;
  groups?: Record<string, string>;
  privacyMode?: boolean;
}

export interface ChatWithToolsRequest extends ChatCompletionRequest {
  tools: Record<string, ToolDefinition>;
  maxSteps?: number;
  toolChoice?: 'auto' | 'none' | 'required';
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
export class VercelAiService implements OnModuleDestroy {
  private readonly logger = new Logger(VercelAiService.name);
  private readonly apiKey: string;
  private readonly gateway: ReturnType<typeof createGateway> | null;
  private readonly posthogClient: PostHog | null;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('AI_GATEWAY_API_KEY', '');
    const posthogApiKey = this.configService.get<string>('POSTHOG_PROJECT_API_KEY', '');
    const posthogHost = this.configService.get<string>('POSTHOG_HOST', 'https://us.i.posthog.com');

    if (!this.apiKey) {
      this.logger.warn('AI_GATEWAY_API_KEY not configured - AI features disabled');
      this.gateway = null;
    } else {
      this.gateway = createGateway({
        apiKey: this.apiKey,
      });
    }

    if (!posthogApiKey) {
      this.posthogClient = null;
      this.logger.warn('POSTHOG_PROJECT_API_KEY not configured - LLM analytics disabled');
    } else {
      this.posthogClient = new PostHog(posthogApiKey, {
        host: posthogHost,
      });
      this.logger.log('PostHog LLM analytics enabled');
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.posthogClient) return;
    try {
      await this.posthogClient.shutdown();
    } catch (error) {
      this.logger.warn(
        `Failed to shutdown PostHog client: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  async flushLlmAnalytics(): Promise<void> {
    if (!this.posthogClient) return;
    await this.posthogClient.flush();
  }

  private sanitizeAnalytics(analytics?: LlmAnalyticsContext): LlmAnalyticsContext | undefined {
    if (!analytics) {
      return analytics;
    }

    return {
      ...analytics,
      properties: redactPiiInUnknown(analytics.properties ?? {}, { keepEmails: false }) as Record<
        string,
        unknown
      >,
    };
  }

  private identifyForTracing(analytics?: LlmAnalyticsContext): void {
    if (!this.posthogClient || !analytics?.distinctId) return;
  }

  private withPosthogTracing<TModel>(model: TModel, analytics?: LlmAnalyticsContext): TModel {
    if (!this.posthogClient) return model;
    const sanitizedAnalytics = this.sanitizeAnalytics(analytics);
    this.identifyForTracing(sanitizedAnalytics);
    return withTracing(model, this.posthogClient, {
      posthogDistinctId: sanitizedAnalytics?.distinctId,
      posthogTraceId: sanitizedAnalytics?.traceId,
      posthogProperties: sanitizedAnalytics?.properties,
      posthogGroups: sanitizedAnalytics?.groups,
      posthogPrivacyMode: sanitizedAnalytics?.privacyMode ?? false,
    }) as TModel;
  }

  getLanguageModel(
    modelId: string,
    analytics?: LlmAnalyticsContext,
  ): ReturnType<ReturnType<typeof createGateway>['languageModel']> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }
    return this.withPosthogTracing(this.gateway.languageModel(modelId), analytics);
  }

  getEmbeddingModel(
    modelId: string,
    analytics?: LlmAnalyticsContext,
  ): ReturnType<ReturnType<typeof createGateway>['embeddingModel']> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }
    return this.withPosthogTracing(this.gateway.embeddingModel(modelId), analytics);
  }

  private isContentPartEmpty(part: ContentPart): boolean {
    if (part.type === 'text') return !part.text?.trim();
    if (part.type === 'image') return !part.image?.trim();
    if (part.type === 'file') return !part.data?.trim() || !part.mediaType?.trim();
    return false;
  }

  private isMessageContentEmpty(content: MessageContent): boolean {
    if (typeof content === 'string') return !content.trim();
    if (!Array.isArray(content) || content.length === 0) return true;
    return content.every((part) => this.isContentPartEmpty(part));
  }

  private formatStreamError(error: unknown): string {
    if (error instanceof Error) {
      return error.message || error.name;
    }

    if (typeof error === 'string') {
      return error;
    }

    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>;
      const message =
        typeof record.message === 'string'
          ? record.message
          : typeof record.error === 'string'
            ? record.error
            : undefined;
      const code =
        typeof record.code === 'string' || typeof record.code === 'number'
          ? String(record.code)
          : undefined;

      if (message && code) {
        return `${code}: ${message}`;
      }

      if (message) {
        return message;
      }

      try {
        const json = JSON.stringify(error);
        if (json && json !== '{}') {
          return json;
        }
      } catch {
        // Fall through to inspect for circular or non-serializable values.
      }

      return inspect(error, { depth: 3, breakLength: 160 });
    }

    return 'Unknown stream error';
  }

  private sanitizeMessages(
    messages: ChatCompletionRequest['messages'],
  ): ChatCompletionRequest['messages'] {
    const sanitized = messages.filter((m) => !this.isMessageContentEmpty(m.content));
    const removed = messages.length - sanitized.length;
    if (removed > 0) {
      this.logger.warn(`Dropped ${removed} empty message(s) before LLM call`);
    }
    return sanitized;
  }

  isAvailable(): boolean {
    return this.gateway !== null;
  }

  getGateway(): ReturnType<typeof createGateway> | null {
    return this.gateway;
  }

  private buildStreamingProviderOptions(
    modelId: string,
    providerOptions?: ChatCompletionRequest['providerOptions'],
  ): ChatCompletionRequest['providerOptions'] | undefined {
    if (!modelId.startsWith('fireworks/qwen3')) {
      return providerOptions;
    }

    return {
      ...providerOptions,
      fireworks: {
        ...providerOptions?.fireworks,
        reasoningEffort: providerOptions?.fireworks?.reasoningEffort ?? 'none',
      },
      'openai-compatible': {
        ...providerOptions?.['openai-compatible'],
        reasoningEffort: providerOptions?.['openai-compatible']?.reasoningEffort ?? 'none',
      },
    };
  }

  /**
   * Stream chat completion using AI SDK streamText
   * Model format: "provider/model" (e.g., "fireworks/kimi-k2.5")
   */
  async *streamChatText(request: ChatCompletionRequest): AsyncGenerator<string> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }

    this.logger.debug(`Streaming chat request: model=${request.model}`);

    const model = this.getLanguageModel(request.model, request.analytics);

    const sanitizedMessages = this.sanitizeMessages(request.messages);
    const providerOptions = this.buildStreamingProviderOptions(
      request.model,
      request.providerOptions,
    );
    const { textStream } = streamText({
      model,
      // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
      messages: sanitizedMessages as ModelMessage[],
      providerOptions,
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

    const model = this.getLanguageModel(request.model, request.analytics);

    const sanitizedMessages = this.sanitizeMessages(request.messages);
    const { text } = await generateText({
      model,
      // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
      messages: sanitizedMessages as ModelMessage[],
      providerOptions: request.providerOptions,
    });

    return text;
  }

  /**
   * Stream chat with tool support - AI decides when to use tools
   */
  async *streamChatWithTools(request: ChatWithToolsRequest): AsyncGenerator<StreamEvent> {
    if (!this.gateway) {
      yield { type: 'error', error: 'AI Gateway not configured' };
      return;
    }

    this.logger.debug(
      `Streaming chat with tools: model=${request.model}, tools=${Object.keys(request.tools).join(', ')}`,
    );

    const model = this.getLanguageModel(request.model, request.analytics);

    // Build tools object for streamText
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aiTools: Record<string, any> = {};
    for (const [name, def] of Object.entries(request.tools)) {
      const toolDef = def;
      aiTools[name] = {
        description: toolDef.description,
        inputSchema: toolDef.inputSchema,
        execute: async (args: unknown) => {
          this.logger.debug(`Executing tool: ${name}, args: ${JSON.stringify(args)}`);
          return toolDef.execute(args);
        },
      };
    }

    try {
      const sanitizedMessages = this.sanitizeMessages(request.messages);
      const providerOptions = this.buildStreamingProviderOptions(
        request.model,
        request.providerOptions,
      );
      const result = streamText({
        model,
        // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
        messages: sanitizedMessages as ModelMessage[],
        system: request.system,
        tools: aiTools,
        toolChoice: request.toolChoice,
        providerOptions,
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
            this.logger.debug(`Tool call: ${part.toolName}, input=${JSON.stringify(part.input)}`);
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
              `Tool error: ${part.toolName} - ${this.formatStreamError(part.error)}`,
            );
            yield {
              type: 'tool_result',
              toolResult: {
                id: part.toolCallId,
                name: part.toolName,
                result: { error: this.formatStreamError(part.error) },
              },
            };
            break;

          case 'reasoning-start':
          case 'reasoning-delta':
          case 'reasoning-end':
            this.logger.debug(`Reasoning event: ${part.type}`);
            break;

          case 'error':
            this.logger.error(`Stream error event: ${this.formatStreamError(part.error)}`);
            yield { type: 'error', error: this.formatStreamError(part.error) };
            return;

          case 'abort':
            this.logger.warn('Stream aborted before completion');
            yield { type: 'error', error: 'The AI response was interrupted before it finished.' };
            return;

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
            this.logger.warn(`Unknown fullStream event: type=${(part as { type: string }).type}`);
            break;
        }
      }

      this.logger.log(`fullStream completed: ${eventCount} events total`);
      yield { type: 'done' };
    } catch (error) {
      const message = this.formatStreamError(error);
      const stack = error instanceof Error ? error.stack : '';
      this.logger.error(`Stream with tools error: ${message}`);
      this.logger.error(`Stream error stack: ${stack}`);
      yield { type: 'error', error: message };
    }
  }
}
