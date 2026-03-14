import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '@paralleldrive/cuid2';
import { PostHog } from 'posthog-node';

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
    this.analytics.captureEvent(
      failed ? 'ai_span_failed' : 'ai_span_completed',
      this.identifiers,
      {
        spanName: this.name,
        spanKind: this.kind,
        durationMs,
        input: this.input,
        output: payload?.output,
        statusMessage: payload?.statusMessage,
        ...payload?.metadata,
      },
    );
  }
}

export class PosthogTraceHandle {
  readonly id: string;
  private readonly startedAt = Date.now();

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

  update(payload: {
    output?: unknown;
    metadata?: Record<string, unknown>;
  }): void {
    this.analytics.captureEvent('ai_trace_updated', this.identifiers, {
      traceName: this.name,
      output: payload.output,
      ...payload.metadata,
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
        statusMessage,
      },
    );
  }
}

@Injectable()
export class PosthogAnalyticsService implements OnModuleDestroy {
  private readonly logger = new Logger(PosthogAnalyticsService.name);
  private readonly client: PostHog | null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>(
      'POSTHOG_PROJECT_API_KEY',
      '',
    );
    const host = this.configService.get<string>(
      'POSTHOG_HOST',
      'https://us.i.posthog.com',
    );

    if (!apiKey) {
      this.client = null;
      this.logger.warn(
        'POSTHOG_PROJECT_API_KEY not configured - custom analytics disabled',
      );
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

  private extractUserEmail(
    properties?: Record<string, unknown>,
  ): string | undefined {
    const candidate =
      (typeof properties?.userEmail === 'string' && properties.userEmail) ||
      (typeof properties?.email === 'string' && properties.email) ||
      undefined;

    if (!candidate) return undefined;

    const email = candidate.trim().toLowerCase();
    if (!email || email === 'unknown@example.com') return undefined;
    return email;
  }

  private identifyDistinctId(
    distinctId: string | undefined,
    properties?: Record<string, unknown>,
  ): void {
    if (!this.client || !distinctId) return;
    const email = this.extractUserEmail(properties);
    if (!email) return;
    this.client.identify({
      distinctId,
      properties: {
        email,
        userEmail: email,
      },
    });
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
    this.identifyDistinctId(options.userId, options.metadata);
    const identifiers: TraceIdentifiers = {
      distinctId: options.userId || 'system',
      traceId,
      groups:
        typeof options.metadata?.organizationId === 'string'
          ? { organization: options.metadata.organizationId }
          : undefined,
      properties: options.metadata,
    };

    return new PosthogTraceHandle(
      this,
      identifiers,
      options.name,
      options.input,
    );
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
    this.identifyDistinctId(distinctId, mergedProperties);
    const email = this.extractUserEmail(mergedProperties);

    this.client.capture({
      event,
      distinctId,
      properties: email
        ? {
            ...mergedProperties,
            $set: {
              email,
              userEmail: email,
            },
          }
        : mergedProperties,
      groups: identifiers.groups,
    });
  }

  async flush(): Promise<void> {
    if (!this.client) return;
    await this.client.flush();
  }
}
