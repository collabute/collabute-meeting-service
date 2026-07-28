import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

type OTLPAttributeValue = {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
};

type OTLPLogRecord = {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: Array<{ key: string; value: OTLPAttributeValue }>;
};

const SEVERITY_NUMBERS: Record<LogLevel, number> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

const SEVERITY_TEXT: Record<LogLevel, string> = {
  trace: 'TRACE',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
  fatal: 'FATAL',
};

@Injectable()
export class PosthogLogsService implements OnModuleDestroy {
  private readonly logger = new Logger(PosthogLogsService.name);
  private readonly apiKey: string | null;
  private readonly host: string;
  private readonly pendingLogs: OTLPLogRecord[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly flushIntervalMs = 5000;
  private readonly maxBatchSize = 20;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('POSTHOG_PROJECT_API_KEY', '');
    this.host = this.configService.get<string>('POSTHOG_HOST', 'https://us.i.posthog.com');

    if (!apiKey) {
      this.apiKey = null;
      this.logger.warn('POSTHOG_PROJECT_API_KEY not configured - PostHog logs disabled');
      return;
    }

    this.apiKey = apiKey;
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
  }

  isEnabled(): boolean {
    return Boolean(this.apiKey);
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.queue('debug', message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.queue('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.queue('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.queue('error', message, context);
  }

  private queue(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    if (!this.apiKey) return;

    const attributes: Array<{ key: string; value: OTLPAttributeValue }> = [
      this.toAttr('service.name', 'collabute-meeting-service'),
      this.toAttr('deployment.environment', process.env.NODE_ENV ?? 'development'),
    ];

    if (context) {
      for (const [key, value] of Object.entries(context)) {
        if (value !== undefined && value !== null) {
          attributes.push(this.toAttr(key, value));
        }
      }
    }

    this.pendingLogs.push({
      timeUnixNano: String(Date.now() * 1_000_000),
      severityNumber: SEVERITY_NUMBERS[level],
      severityText: SEVERITY_TEXT[level],
      body: { stringValue: message },
      attributes,
    });

    if (this.pendingLogs.length >= this.maxBatchSize || level === 'error' || level === 'fatal') {
      void this.flush();
    }
  }

  private toAttr(
    key: string,
    value: unknown,
  ): {
    key: string;
    value: OTLPAttributeValue;
  } {
    if (typeof value === 'boolean') {
      return { key, value: { boolValue: value } };
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return { key, value: { stringValue: String(value) } };
      }
      if (Number.isInteger(value)) {
        return { key, value: { intValue: String(value) } };
      }
      return { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: String(value) } };
  }

  private buildBody(logs: OTLPLogRecord[]): object {
    return {
      resourceLogs: [
        {
          resource: {
            attributes: [
              this.toAttr('service.name', 'collabute-meeting-service'),
              this.toAttr('deployment.environment', process.env.NODE_ENV ?? 'development'),
            ],
          },
          scopeLogs: [
            {
              scope: {
                name: 'collabute-meeting-service',
              },
              logRecords: logs,
            },
          ],
        },
      ],
    };
  }

  async flush(): Promise<void> {
    if (!this.apiKey || this.pendingLogs.length === 0) return;

    const logs = this.pendingLogs.splice(0, this.pendingLogs.length);

    try {
      const response = await fetch(`${this.host}/i/v1/logs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(this.buildBody(logs)),
      });

      if (!response.ok) {
        const responseText = await response.text().catch(() => '');
        this.logger.warn(
          `Failed to send PostHog logs (${response.status}): ${responseText.slice(0, 300)}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Failed to send PostHog logs: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }
}
