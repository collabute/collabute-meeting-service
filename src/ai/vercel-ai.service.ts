import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { formatStreamErrorMessage } from '../common/utils/stream-error';
import {
  streamText,
  generateText,
  embed,
  isStepCount,
  type ModelMessage,
  type StepResult,
  type PrepareStepFunction,
} from 'ai';
import { withTracing } from '@posthog/ai';
import { PostHog } from 'posthog-node';
import { z } from 'zod';
import { redactPiiInUnknown } from '../chat/pii-redact';
import {
  createOpenRouterChatProvider,
  createOpenRouterProvider,
  OPENROUTER_CHAT_MODEL,
  OPENROUTER_DEFAULT_ARTIFACT_MODEL,
  OPENROUTER_EMBEDDING_MODEL,
  withRollingCacheBreakpoint,
} from './openrouter-provider';
import {
  buildDeterministicToolCompletion,
  confirmationQuestion,
  serializeToolCompletionContext,
  type ToolCompletionRecord,
} from './tool-completion';
import { StreamIdleWatchdog, type StreamIdleTimeout } from './stream-idle-watchdog';
import { scrubLlmAnalyticsEvent } from './posthog-privacy';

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
    /** Per-message provider settings, e.g. a prompt-cache breakpoint. */
    providerOptions?: Record<string, JsonObject>;
  }>;
  maxOutputTokens?: number;
  instructions?: string;
  analytics?: LlmAnalyticsContext;
  providerOptions?: Record<string, JsonObject>;
  abortSignal?: AbortSignal;
}

/** Per-call details the AI SDK passes to a tool's execute(). */
export interface ToolExecuteOptions {
  /** The model's tool call id (matches the `tool_call` stream event id). */
  toolCallId?: string;
  /** Aborts on request cancel and on stream timeouts. */
  abortSignal?: AbortSignal;
}

export interface ToolDefinition {
  description: string;
  inputSchema: z.ZodType<unknown>;
  execute: (args: unknown, options?: ToolExecuteOptions) => Promise<unknown>;
  /**
   * What the model sees instead of the full result. The `tool_result` stream
   * event still carries the full result for the client.
   */
  toModelOutput?: (result: unknown) => JsonValue;
  /**
   * Text and images for the model (e.g. a page screenshot). Null falls back
   * to toModelOutput, or the result as JSON.
   */
  toModelContent?: (result: unknown) => ToolModelContentPart[] | null;
}

export type ToolModelContentPart =
  | { type: 'text'; text: string }
  | { type: 'file-data'; data: string; mediaType: string };

export interface StreamTimeoutConfig {
  totalMs: number;
  stepMs: number;
  chunkMs: number;
}

export interface LlmAnalyticsContext {
  distinctId?: string;
  traceId?: string;
  properties?: Record<string, unknown>;
  groups?: Record<string, string>;
}

type PosthogTracedModel = Parameters<typeof withTracing>[0];

/**
 * Stops at `maxSteps`, or at `extend.maxSteps` once any step has called one of
 * `extend.toolNames`.
 */
export function stopAfterStepBudget(
  maxSteps: number,
  extend: { maxSteps: number; toolNames: ReadonlySet<string> },
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ({ steps }: { steps: ReadonlyArray<StepResult<any>> }): boolean => {
    const extended = steps.some((step) =>
      step.toolCalls.some((call) => extend.toolNames.has(call.toolName)),
    );
    return steps.length >= (extended ? Math.max(maxSteps, extend.maxSteps) : maxSteps);
  };
}

// AI SDK 7 requires an explicit tool-set argument; our tools are built dynamically.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AiPrepareStepFunction = PrepareStepFunction<Record<string, any>>;

export interface ChatWithToolsRequest extends ChatCompletionRequest {
  tools: Record<string, ToolDefinition>;
  maxSteps?: number;
  /**
   * A bigger step budget that starts once the model calls one of these tools.
   * A chat routed as a quick answer can turn into browser work, and a page
   * takes many steps (snapshot, click, snapshot, type).
   */
  extendSteps?: { maxSteps: number; toolNames: ReadonlySet<string> };
  toolChoice?: 'auto' | 'none' | 'required';
  /**
   * Progressive disclosure: the full `tools` set is registered with the model,
   * but only `activeTools` are visible on the first step (keeps prompt size small).
   * `prepareStep` recomputes the visible set before each subsequent step so the
   * model can activate more tools on demand (via the load_tools meta-tool).
   */
  activeTools?: string[];
  prepareStep?: AiPrepareStepFunction;
  /**
   * Overrides the default stream timeouts. Client tools (the browser agent)
   * wait on the user for minutes inside one step, which the defaults would abort.
   */
  timeout?: StreamTimeoutConfig;
  /**
   * Stops the run when the stream has been silent this long, unless one of
   * the exempt tools is running. For runs whose `timeout` is long because a
   * tool may take minutes: a stalled model is still noticed quickly.
   */
  idleTimeout?: StreamIdleTimeout;
}

export interface StreamEvent {
  /** `reasoning` carries a delta of the model's thinking, shown live in chat. */
  type: 'chunk' | 'reasoning' | 'tool_call' | 'tool_result' | 'done' | 'error';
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

/**
 * Stream parts that mark the gap between two model rounds rather than output
 * from one: after them the next thing to arrive is the provider's first chunk.
 * The SDK emits finish-step once a round's tools have all reported. Tool
 * results and errors are not in this set: an invalid tool call reports its
 * error while the model is still streaming.
 */
const BETWEEN_ROUNDS_PARTS: ReadonlySet<string> = new Set(['start', 'start-step', 'finish-step']);

/**
 * Whether a stream part is output from the model, by the SDK's own test for
 * its chunk timer (isOutputChunk in stream-text.ts). Parts that only open or
 * close a block (text-start, response metadata) are not: a provider can send
 * those and then take its time over the first word.
 */
function isModelOutputPart(part: { type: string; text?: unknown; delta?: unknown }): boolean {
  switch (part.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return typeof part.text === 'string' && part.text.length > 0;
    case 'tool-input-delta':
      return typeof part.delta === 'string' && part.delta.length > 0;
    case 'tool-call':
    case 'file':
    case 'reasoning-file':
      return true;
    default:
      return false;
  }
}

const OPENROUTER_STREAM_TIMEOUT = {
  totalMs: 4 * 60 * 1000,
  stepMs: 2 * 60 * 1000,
  chunkMs: 45 * 1000,
} as const;

/**
 * Browser-intent runs only: a step can wait up to 10 minutes on the user's
 * fill review, and the chunk timer keeps running while a tool executes, so
 * chunkMs must outlast the longest client tool. The total stays under the
 * gateway's 15-minute chat stream budget so we end cleanly.
 */
export const CLIENT_TOOL_STREAM_TIMEOUT: StreamTimeoutConfig = {
  totalMs: 14.5 * 60 * 1000,
  stepMs: 12 * 60 * 1000,
  chunkMs: 11 * 60 * 1000,
};

/**
 * Runs that can call createArtifact: generation takes up to 3 minutes plus PDF
 * rendering inside one tool call, and the chunk timer keeps running meanwhile.
 * The total stays under the gateway's 15-minute chat stream budget.
 */
/** Background jobs run unattended and take many tool steps; nobody waits on them. */
export const BACKGROUND_JOB_STREAM_TIMEOUT: StreamTimeoutConfig = {
  totalMs: 10 * 60 * 1000,
  stepMs: 3 * 60 * 1000,
  chunkMs: 2 * 60 * 1000,
};

export const ARTIFACT_STREAM_TIMEOUT: StreamTimeoutConfig = {
  totalMs: 8 * 60 * 1000,
  stepMs: 5 * 60 * 1000,
  chunkMs: 4.5 * 60 * 1000,
};

/**
 * Chat turns that can use the user's Mac: AppleScript and Shortcuts get up
 * to a minute inside one tool call while the chunk timer runs, and a read →
 * act → check loop is many short rounds.
 */
export const MAC_CONTROL_STREAM_TIMEOUT: StreamTimeoutConfig = {
  totalMs: 6 * 60 * 1000,
  stepMs: 2 * 60 * 1000,
  chunkMs: 90 * 1000,
};

/** A background job that can also create a file: the longer of each limit. */
export const ARTIFACT_JOB_STREAM_TIMEOUT: StreamTimeoutConfig = {
  totalMs: Math.max(BACKGROUND_JOB_STREAM_TIMEOUT.totalMs, ARTIFACT_STREAM_TIMEOUT.totalMs),
  stepMs: Math.max(BACKGROUND_JOB_STREAM_TIMEOUT.stepMs, ARTIFACT_STREAM_TIMEOUT.stepMs),
  chunkMs: Math.max(BACKGROUND_JOB_STREAM_TIMEOUT.chunkMs, ARTIFACT_STREAM_TIMEOUT.chunkMs),
};

@Injectable()
export class VercelAiService implements OnModuleDestroy {
  private readonly logger = new Logger(VercelAiService.name);
  private readonly apiKey: string;
  private readonly provider: ReturnType<typeof createOpenRouterProvider> | null;
  private readonly chatProvider: ReturnType<typeof createOpenRouterChatProvider> | null;
  private readonly posthogClient: PostHog | null;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('OPENROUTER_API_KEY', '');
    const posthogApiKey = this.configService.get<string>('POSTHOG_PROJECT_API_KEY', '');
    const posthogHost = this.configService.get<string>('POSTHOG_HOST', 'https://us.i.posthog.com');

    if (!this.apiKey) {
      this.logger.warn('OPENROUTER_API_KEY not configured - AI features disabled');
      this.provider = null;
      this.chatProvider = null;
    } else {
      this.provider = createOpenRouterProvider(this.apiKey);
      this.chatProvider = createOpenRouterChatProvider(this.apiKey);
    }

    if (!posthogApiKey) {
      this.posthogClient = null;
      this.logger.warn('POSTHOG_PROJECT_API_KEY not configured - LLM analytics disabled');
    } else {
      this.posthogClient = new PostHog(posthogApiKey, {
        host: posthogHost,
        before_send: scrubLlmAnalyticsEvent,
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
    return withTracing(model as PosthogTracedModel, this.posthogClient, {
      posthogDistinctId: sanitizedAnalytics?.distinctId,
      posthogTraceId: sanitizedAnalytics?.traceId,
      posthogProperties: sanitizedAnalytics?.properties,
      posthogGroups: sanitizedAnalytics?.groups,
      // Always on: PostHog gets token counts, latency, model, cost and trace
      // IDs, never prompts or outputs. Not a per-call option.
      posthogPrivacyMode: true,
    }) as TModel;
  }

  getLanguageModel(
    modelId: string,
    analytics?: LlmAnalyticsContext,
  ): Parameters<typeof generateText>[0]['model'] {
    if (!this.chatProvider) {
      throw new Error('OpenRouter not configured');
    }
    if (modelId !== OPENROUTER_CHAT_MODEL) {
      this.logger.warn(`Ignoring non-compliant model "${modelId}"; using ${OPENROUTER_CHAT_MODEL}`);
    }
    return this.withPosthogTracing(
      this.chatProvider.chat(OPENROUTER_CHAT_MODEL),
      analytics,
    ) as unknown as Parameters<typeof generateText>[0]['model'];
  }

  /**
   * Model for files the agent writes (createArtifact). Unlike
   * getLanguageModel it is not pinned to the chat model: ARTIFACT_MODEL, else
   * OPENROUTER_DEFAULT_ARTIFACT_MODEL.
   */
  getArtifactModel(analytics?: LlmAnalyticsContext): Parameters<typeof generateText>[0]['model'] {
    if (!this.chatProvider) {
      throw new Error('OpenRouter not configured');
    }
    const modelId =
      this.configService.get<string>('ARTIFACT_MODEL')?.trim() || OPENROUTER_DEFAULT_ARTIFACT_MODEL;
    return this.withPosthogTracing(
      this.chatProvider.chat(modelId),
      analytics,
    ) as unknown as Parameters<typeof generateText>[0]['model'];
  }

  getEmbeddingModel(
    modelId: string,
    analytics?: LlmAnalyticsContext,
  ): Parameters<typeof embed>[0]['model'] {
    if (!this.provider) {
      throw new Error('OpenRouter not configured');
    }
    if (modelId !== OPENROUTER_EMBEDDING_MODEL) {
      this.logger.warn(
        `Ignoring unsupported embedding model "${modelId}"; using ${OPENROUTER_EMBEDDING_MODEL}`,
      );
    }
    return this.withPosthogTracing(
      this.provider.embeddingModel(OPENROUTER_EMBEDDING_MODEL),
      analytics,
    ) as unknown as Parameters<typeof embed>[0]['model'];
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
    return formatStreamErrorMessage(error);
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
    return this.provider !== null;
  }

  getGateway(): ReturnType<typeof createOpenRouterProvider> | null {
    return this.provider;
  }

  /**
   * Stream chat completion using AI SDK streamText
   * The requested model is centrally pinned to anthropic/claude-haiku-5.5.
   */
  async *streamChatText(request: ChatCompletionRequest): AsyncGenerator<string> {
    for await (const event of this.streamChatTextEvents(request)) {
      if (event.type === 'chunk') yield event.content;
    }
  }

  /**
   * Same as `streamChatText`, but also yields the model's thinking as
   * `reasoning` events so chat surfaces can show it live.
   */
  async *streamChatTextEvents(
    request: ChatCompletionRequest,
  ): AsyncGenerator<{ type: 'chunk' | 'reasoning'; content: string }> {
    if (!this.provider) {
      throw new Error('OpenRouter not configured');
    }

    this.logger.debug(`Streaming chat request: model=${OPENROUTER_CHAT_MODEL}`);

    const model = this.getLanguageModel(request.model, request.analytics);

    const sanitizedMessages = this.sanitizeMessages(request.messages);
    const result = streamText({
      model,
      // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
      messages: sanitizedMessages as ModelMessage[],
      // Callers embed their system prompt as the first message rather than passing `instructions`.
      allowSystemInMessages: true,
      providerOptions: request.providerOptions,
      abortSignal: request.abortSignal,
      timeout: OPENROUTER_STREAM_TIMEOUT,
    });

    let finishReason: string | undefined;
    let rawFinishReason: string | undefined;
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        if (part.text) yield { type: 'chunk', content: part.text };
        continue;
      }
      if (part.type === 'reasoning-delta') {
        if (part.text) yield { type: 'reasoning', content: part.text };
        continue;
      }
      if (part.type === 'finish' || part.type === 'finish-step') {
        finishReason = part.finishReason;
        rawFinishReason = part.rawFinishReason;
      }
    }
    if (finishReason) {
      this.logger.log(
        `streamChatText finished: finishReason=${finishReason} rawFinishReason=${rawFinishReason ?? 'none'}`,
      );
    }
  }

  /**
   * Generate complete text response using AI SDK generateText
   * The requested model is centrally pinned to anthropic/claude-haiku-5.5.
   */
  async generateChatText(request: ChatCompletionRequest): Promise<string> {
    if (!this.provider) {
      throw new Error('OpenRouter not configured');
    }

    this.logger.debug(`Generating chat response: model=${OPENROUTER_CHAT_MODEL}`);

    const model = this.getLanguageModel(request.model, request.analytics);

    const sanitizedMessages = this.sanitizeMessages(request.messages);
    const { text } = await generateText({
      model,
      // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
      messages: sanitizedMessages as ModelMessage[],
      allowSystemInMessages: true,
      providerOptions: request.providerOptions,
      abortSignal: request.abortSignal,
      timeout: OPENROUTER_STREAM_TIMEOUT,
    });

    return text;
  }

  /**
   * Stream chat with tool support - AI decides when to use tools
   */
  async *streamChatWithTools(request: ChatWithToolsRequest): AsyncGenerator<StreamEvent> {
    if (!this.provider) {
      yield { type: 'error', error: 'OpenRouter not configured' };
      return;
    }

    this.logger.debug(
      `Streaming chat with tools: model=${OPENROUTER_CHAT_MODEL}, tools=${Object.keys(request.tools).join(', ')}`,
    );

    const model = this.getLanguageModel(request.model, request.analytics);

    // Stops the SDK run from outside when the stream goes quiet.
    const idleAbort = new AbortController();
    const watchdog = request.idleTimeout
      ? new StreamIdleWatchdog(request.idleTimeout, () => idleAbort.abort())
      : null;
    const abortSignal = watchdog
      ? AbortSignal.any(
          [request.abortSignal, idleAbort.signal].filter(
            (signal): signal is AbortSignal => signal !== undefined,
          ),
        )
      : request.abortSignal;

    // Build tools object for streamText
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aiTools: Record<string, any> = {};
    for (const [name, def] of Object.entries(request.tools)) {
      const toolDef = def;
      aiTools[name] = {
        description: toolDef.description,
        inputSchema: toolDef.inputSchema,
        execute: async (args: unknown, options?: ToolExecuteOptions) => {
          this.logger.debug(`Executing tool: ${name}, args: ${JSON.stringify(args)}`);
          const watchKey = options?.toolCallId ?? `${name}:${Date.now()}`;
          watchdog?.toolStarted(watchKey, name);
          try {
            return await toolDef.execute(args, {
              toolCallId: options?.toolCallId,
              abortSignal: options?.abortSignal,
            });
          } finally {
            watchdog?.toolFinished(watchKey);
          }
        },
        ...(toolDef.toModelOutput || toolDef.toModelContent
          ? {
              toModelOutput: ({ output }: { output: unknown }) => {
                const content = toolDef.toModelContent?.(output);
                if (content) return { type: 'content' as const, value: content };
                return {
                  type: 'json' as const,
                  value: toolDef.toModelOutput
                    ? toolDef.toModelOutput(output)
                    : ((output ?? null) as JsonValue),
                };
              },
            }
          : {}),
      };
    }

    // `required` forces a tool call on the first step only. Applied to every
    // step, it leaves the model no way to write its final answer: after a
    // prepare tool it repeats its closing line and the stream stalls until the
    // chunk timeout.
    const callerPrepareStep = request.prepareStep;
    const prepareStep: AiPrepareStepFunction = async (options) => {
      const step = callerPrepareStep ? await callerPrepareStep(options) : undefined;
      if (options.stepNumber === 0) return step;
      // Later steps read earlier tool results (page snapshots) from cache.
      const messages = withRollingCacheBreakpoint(step?.messages ?? options.messages);
      if (request.toolChoice === 'required' && !step?.toolChoice) {
        return { ...step, toolChoice: 'auto', messages };
      }
      return { ...step, messages };
    };

    try {
      const sanitizedMessages = this.sanitizeMessages(request.messages);
      const result = streamText({
        model,
        // Cast to ModelMessage[] for type compatibility - content supports both string and multimodal parts
        messages: sanitizedMessages as ModelMessage[],
        instructions: request.instructions,
        allowSystemInMessages: true,
        tools: aiTools,
        toolChoice: request.toolChoice,
        providerOptions: request.providerOptions,
        stopWhen: request.extendSteps
          ? stopAfterStepBudget(request.maxSteps ?? 3, request.extendSteps)
          : isStepCount(request.maxSteps ?? 3),
        // Progressive disclosure: only `activeTools` are sent on step 0; `prepareStep`
        // re-expands the visible set on later steps (e.g. after load_tools runs).
        ...(request.activeTools ? { activeTools: request.activeTools } : {}),
        prepareStep: prepareStep as PrepareStepFunction<typeof aiTools>,
        abortSignal,
        timeout: request.timeout ?? OPENROUTER_STREAM_TIMEOUT,
      });
      // Checked often enough that a stall is caught within a quarter of the limit.
      watchdog?.start(Math.max(10, Math.min(1000, (request.idleTimeout?.idleMs ?? 0) / 4)));

      // Stream fullStream events using AI SDK v6 TextStreamPart types
      let eventCount = 0;
      let textSinceLastToolResult = '';
      let hasReasoned = false;
      const toolCompletionRecords: ToolCompletionRecord[] = [];
      // Calls whose input failed the tool's schema never run. The model gets
      // the validation error and usually retries, so the client never sees
      // them: a rejected createArtifact would otherwise show as a failed file.
      const rejectedToolCallIds = new Set<string>();
      for await (const part of result.stream) {
        eventCount++;
        this.logger.log(`fullStream event #${eventCount}: type=${part.type}`);
        if (part.type === 'tool-input-start') watchdog?.toolInputStarted(part.id, part.toolName);
        else if (part.type === 'tool-input-end') watchdog?.toolInputFinished(part.id);
        else if (BETWEEN_ROUNDS_PARTS.has(part.type)) watchdog?.betweenRounds();
        else {
          if (part.type === 'tool-call') watchdog?.toolInputFinished(part.toolCallId);
          if (isModelOutputPart(part)) watchdog?.activity();
        }

        switch (part.type) {
          case 'text-delta':
            if (part.text) {
              textSinceLastToolResult += part.text;
              yield { type: 'chunk', content: part.text };
            }
            break;

          case 'tool-call':
            this.logger.debug(`Tool call: ${part.toolName}, input=${JSON.stringify(part.input)}`);
            if (part.invalid) {
              rejectedToolCallIds.add(part.toolCallId);
              break;
            }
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
            textSinceLastToolResult = '';
            toolCompletionRecords.push({
              name: part.toolName,
              result: part.output,
            });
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
            textSinceLastToolResult = '';
            toolCompletionRecords.push({
              name: part.toolName,
              result: { error: this.formatStreamError(part.error) },
            });
            if (rejectedToolCallIds.has(part.toolCallId)) {
              this.logger.warn(
                `Rejected tool input: ${part.toolName} - ${this.formatStreamError(part.error)}`,
              );
              break;
            }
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
            // Separate thinking from earlier steps (e.g. before and after a tool call).
            if (hasReasoned) yield { type: 'reasoning', content: '\n\n' };
            break;

          case 'reasoning-delta':
            if (part.text) {
              hasReasoned = true;
              yield { type: 'reasoning', content: part.text };
            }
            break;

          case 'reasoning-end':
            break;

          case 'error':
            this.logger.error(`Stream error event: ${this.formatStreamError(part.error)}`);
            yield { type: 'error', error: this.formatStreamError(part.error) };
            return;

          case 'abort':
            this.logger.warn(
              watchdog?.hasFired()
                ? 'Stream stopped: the model went quiet'
                : 'Stream aborted before completion',
            );
            if (!request.abortSignal?.aborted) {
              yield { type: 'error', error: 'The AI response timed out before it finished.' };
            }
            return;

          case 'finish-step':
            this.logger.log(
              `fullStream finish-step: finishReason=${part.finishReason} rawFinishReason=${part.rawFinishReason ?? 'none'}`,
            );
            break;

          case 'finish':
            this.logger.log(
              `fullStream finish: finishReason=${part.finishReason} rawFinishReason=${part.rawFinishReason ?? 'none'}`,
            );
            break;

          case 'start':
          case 'start-step':
          case 'text-start':
          case 'text-end':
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
      if (toolCompletionRecords.length > 0 && !textSinceLastToolResult.trim()) {
        const recoveryText =
          confirmationQuestion(toolCompletionRecords) ??
          (await this.synthesizeToolCompletion(request, toolCompletionRecords));
        yield { type: 'chunk', content: recoveryText };
      }
      yield { type: 'done' };
    } catch (error) {
      const message = this.formatStreamError(error);
      const stack = error instanceof Error ? error.stack : '';
      if (request.abortSignal?.aborted) {
        this.logger.debug('Stream stopped after the downstream client disconnected');
        return;
      }
      if (watchdog?.hasFired()) {
        this.logger.warn('Stream stopped: the model went quiet');
        yield { type: 'error', error: 'The AI response timed out before it finished.' };
        return;
      }
      this.logger.error(`Stream with tools error: ${message}`);
      this.logger.error(`Stream error stack: ${stack}`);
      yield { type: 'error', error: message };
    } finally {
      watchdog?.stop();
    }
  }

  private async synthesizeToolCompletion(
    request: ChatWithToolsRequest,
    records: ToolCompletionRecord[],
  ): Promise<string> {
    const deterministicFallback = buildDeterministicToolCompletion(records);
    const lastUserMessage = [...request.messages]
      .reverse()
      .find((message) => message.role === 'user');
    const userRequest =
      typeof lastUserMessage?.content === 'string'
        ? lastUserMessage.content
        : JSON.stringify(lastUserMessage?.content ?? '');

    try {
      const model = this.getLanguageModel(request.model, {
        ...request.analytics,
        properties: {
          ...request.analytics?.properties,
          completionRecovery: true,
          recoveredToolResultCount: records.length,
        },
      });
      const { text } = await generateText({
        model,
        instructions:
          'Write the final user-facing answer using only the supplied tool results. ' +
          'Lead with the answer, be specific and actionable, and do not mention tools, traces, ' +
          'step limits, hidden context, or this recovery instruction. If a write action was ' +
          'prepared, summarize the preview without claiming it was executed.',
        messages: [
          {
            role: 'user',
            content:
              `Original request:\n${userRequest.slice(0, 4_000)}\n\n` +
              `Retrieved results:\n${serializeToolCompletionContext(records)}`,
          },
        ],
        providerOptions: request.providerOptions,
        abortSignal: request.abortSignal,
        timeout: OPENROUTER_STREAM_TIMEOUT,
      });
      const normalized = text.trim();
      if (normalized) return normalized;
      this.logger.warn('Tool completion synthesis returned empty text; using deterministic answer');
    } catch (error) {
      this.logger.warn(
        `Tool completion synthesis failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return deterministicFallback;
  }
}
