import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Langfuse } from 'langfuse';

export interface TraceContext {
  traceId: string;
  userId?: string;
  sessionId?: string;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class LangfuseService implements OnModuleDestroy {
  private readonly logger = new Logger(LangfuseService.name);
  private readonly client: Langfuse | null;

  constructor(private readonly configService: ConfigService) {
    const publicKey = this.configService.get<string>('LANGFUSE_PUBLIC_KEY');
    const secretKey = this.configService.get<string>('LANGFUSE_SECRET_KEY');
    const baseUrl = this.configService.get<string>('LANGFUSE_BASE_URL');

    if (!publicKey || !secretKey) {
      this.logger.warn('Langfuse not configured - tracing disabled');
      this.client = null;
    } else {
      this.client = new Langfuse({
        publicKey,
        secretKey,
        baseUrl: baseUrl || 'https://cloud.langfuse.com',
      });
      this.logger.log('Langfuse tracing enabled');
    }
  }

  async onModuleDestroy() {
    if (this.client) {
      await this.client.shutdownAsync();
    }
  }

  isEnabled(): boolean {
    return this.client !== null;
  }

  /**
   * Create a new trace for a chat session
   */
  createTrace(options: {
    name: string;
    userId?: string;
    sessionId?: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
  }) {
    if (!this.client) return null;

    return this.client.trace({
      name: options.name,
      userId: options.userId,
      sessionId: options.sessionId,
      input: options.input,
      metadata: options.metadata,
    });
  }

  /**
   * Create a generation span for LLM calls
   */
  createGeneration(
    trace: ReturnType<Langfuse['trace']>,
    options: {
      name: string;
      model: string;
      input: unknown;
      metadata?: Record<string, unknown>;
    },
  ) {
    if (!trace) return null;

    return trace.generation({
      name: options.name,
      model: options.model,
      input: options.input,
      metadata: options.metadata,
    });
  }

  /**
   * Create a span for tool execution
   */
  createSpan(
    trace: ReturnType<Langfuse['trace']>,
    options: {
      name: string;
      input?: unknown;
      metadata?: Record<string, unknown>;
    },
  ) {
    if (!trace) return null;

    return trace.span({
      name: options.name,
      input: options.input,
      metadata: options.metadata,
    });
  }

  /**
   * Flush all pending events
   */
  async flush() {
    if (this.client) {
      await this.client.flushAsync();
    }
  }
}
