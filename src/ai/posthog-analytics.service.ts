import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { PostHog } from 'posthog-node';
import { redactPiiInUnknown } from '../chat/pii-redact';
import { summarizeStatusMessage, summarizeTracePayload } from './posthog-privacy';

type TraceIdentifiers = {
  distinctId?: string;
  traceId: string;
  groups?: Record<string, string>;
  properties?: Record<string, unknown>;
};

type EndPayload = {
  output?: unknown;
  statusMessage?: string;
  metadata?: Record<string, unknown>;
};

class PosthogSpanHandle {
  constructor(
    private readonly analytics: PosthogAnalyticsService,
    private readonly identifiers: TraceIdentifiers,
    private readonly name: string,
    private readonly startedAt: number,
    private readonly input?: unknown,
    private readonly kind: 'span' | 'generation' = 'span',
  ) {}

  end(payload?: EndPayload): void {
    const durationMs = Date.now() - this.startedAt;
    const failed = Boolean(payload?.statusMessage);
    this.analytics.captureEvent(failed ? 'ai_span_failed' : 'ai_span_completed', this.identifiers, {
      spanName: this.name,
      spanKind: this.kind,
      durationMs,
      input: summarizeTracePayload(this.input),
      output: summarizeTracePayload(payload?.output),
      statusMessage: summarizeStatusMessage(payload?.statusMessage),
      ...summarizeTracePayload(payload?.metadata),
    });
  }
}

export class PosthogTraceHandle {
  readonly id: string;
  private readonly startedAt = Date.now();
  private latestOutput?: unknown;

  constructor(
    private readonly analytics: PosthogAnalyticsService,
    private readonly identifiers: TraceIdentifiers,
    private readonly name: string,
    private readonly input?: unknown,
  ) {
    this.id = identifiers.traceId;
    this.analytics.captureEvent('ai_trace_started', identifiers, {
      traceName: name,
      input,
    });
  }

  span(options: {
    name: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
  }): PosthogSpanHandle {
    return new PosthogSpanHandle(
      this.analytics,
      this.identifiers,
      options.name,
      Date.now(),
      options.input ?? options.metadata,
      'span',
    );
  }

  generation(options: {
    name: string;
    model?: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
  }): PosthogSpanHandle {
    return new PosthogSpanHandle(
      this.analytics,
      this.identifiers,
      options.name,
      Date.now(),
      {
        model: options.model,
        input: options.input,
        metadata: options.metadata,
      },
      'generation',
    );
  }

  update(payload: { output?: unknown; metadata?: Record<string, unknown> }): void {
    const output = summarizeTracePayload(payload.output);
    if (output !== undefined) {
      this.latestOutput = output;
    }
    this.analytics.captureEvent('ai_trace_updated', this.identifiers, {
      traceName: this.name,
      output,
      ...summarizeTracePayload(payload.metadata),
    });
  }

  end(statusMessage?: string): void {
    const durationMs = Date.now() - this.startedAt;
    this.analytics.captureEvent(
      statusMessage ? 'ai_trace_failed' : 'ai_trace_completed',
      this.identifiers,
      {
        traceName: this.name,
        input: this.input,
        durationMs,
        statusMessage: summarizeStatusMessage(statusMessage),
      },
    );
    this.analytics.captureEvent('$ai_trace', this.identifiers, {
      $ai_trace_id: this.id,
      $ai_span_name: this.name,
      $ai_input_state: this.input,
      $ai_output_state: this.latestOutput,
      $ai_latency: durationMs / 1_000,
      $ai_is_error: Boolean(statusMessage),
      ...(statusMessage ? { $ai_error: summarizeStatusMessage(statusMessage) } : {}),
    });
  }
}

@Injectable()
export class PosthogAnalyticsService implements OnModuleDestroy {
  private readonly logger = new Logger(PosthogAnalyticsService.name);
  private readonly client: PostHog | null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('POSTHOG_PROJECT_API_KEY', '');
    const host = this.configService.get<string>('POSTHOG_HOST', 'https://us.i.posthog.com');

    if (!apiKey) {
      this.client = null;
      this.logger.warn('POSTHOG_PROJECT_API_KEY not configured - custom analytics disabled');
      return;
    }

    this.client = new PostHog(apiKey, { host });
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) return;
    await this.client.shutdown();
  }

  isEnabled(): boolean {
    return this.client !== null;
  }

  private sanitizeAnalyticsValue<T>(value: T): T {
    return redactPiiInUnknown(value, { keepEmails: false });
  }

  private identifyDistinctId(
    distinctId: string | undefined,
    _properties?: Record<string, unknown>,
  ): void {
    if (!this.client || !distinctId) return;
  }

  createTrace(options: {
    name: string;
    userId?: string;
    sessionId?: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
  }): PosthogTraceHandle | null {
    if (!this.client) return null;

    const traceId = options.sessionId || createId();
    // Trace metadata is merged into every event of the trace: only labels
    // (IDs, intents, tool names), numbers and flags are kept, never free text.
    const sanitizedMetadata =
      summarizeTracePayload(this.sanitizeAnalyticsValue(options.metadata ?? {})) ?? {};
    // Only the shape of the input (sizes, counts) is kept, never its text.
    const sanitizedInput = summarizeTracePayload(options.input);

    this.identifyDistinctId(options.userId, sanitizedMetadata);
    const identifiers: TraceIdentifiers = {
      distinctId: options.userId || 'system',
      traceId,
      groups:
        typeof sanitizedMetadata.organizationId === 'string'
          ? { organization: sanitizedMetadata.organizationId }
          : undefined,
      properties: sanitizedMetadata,
    };

    return new PosthogTraceHandle(this, identifiers, options.name, sanitizedInput);
  }

  captureEvent(
    event: string,
    identifiers: TraceIdentifiers,
    properties?: Record<string, unknown>,
  ): void {
    if (!this.client) return;
    const distinctId = identifiers.distinctId || 'system';
    const mergedProperties = {
      traceId: identifiers.traceId,
      ...identifiers.properties,
      ...properties,
    };
    const sanitizedProperties = this.sanitizeAnalyticsValue(mergedProperties) as Record<
      string,
      unknown
    >;

    this.identifyDistinctId(distinctId, sanitizedProperties);

    this.client.capture({
      event,
      distinctId,
      properties: sanitizedProperties,
      groups: identifiers.groups,
    });
  }

  captureCustomEvent(options: {
    event: string;
    userId?: string;
    organizationId?: string;
    traceId?: string;
    properties?: Record<string, unknown>;
  }): void {
    const identifiers: TraceIdentifiers = {
      distinctId: options.userId || 'system',
      traceId: options.traceId || createId(),
      groups: options.organizationId ? { organization: options.organizationId } : undefined,
      properties: options.organizationId ? { organizationId: options.organizationId } : undefined,
    };

    this.captureEvent(options.event, identifiers, options.properties);
  }

  async flush(): Promise<void> {
    if (!this.client) return;
    await this.client.flush();
  }
}
