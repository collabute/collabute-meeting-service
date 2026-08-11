import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface CreateNotificationInput {
  userId: string;
  organizationId: string;
  category?: 'MEETING_SUMMARY' | 'TICKET_UPDATE' | 'BLOCKER_ALERT';
  type:
    | 'SUGGESTION_CREATED'
    | 'TASK_APPROVED'
    | 'TASK_UPDATED'
    | 'TASK_CREATED'
    | 'MEETING_COMPLETED'
    | 'MEETING_STARTING_SOON'
    | 'TRANSCRIPT_READY'
    | 'SYNC_COMPLETED'
    | 'ACTION_ITEM_DETECTED';
  title: string;
  description?: string;
  sourceType?: 'MEETING' | 'SUGGESTION' | 'EXTERNAL_TASK' | 'SYSTEM';
  sourceId?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

type CreateNotificationResponse =
  | { notification: InboxNotificationResponse }
  | { queued: true; deliveryMode: 'BATCHED' }
  | { skipped: true; reason: string };

export interface InboxNotificationResponse {
  id: string;
  title: string;
  description: string | null;
  type: string;
  sourceType: string | null;
  sourceId: string | null;
  actionUrl: string | null;
  read: boolean;
  createdAt: string;
  metadata: Record<string, unknown> | null;
}

const TIMEOUT = 10000;

/**
 * HTTP client for gateway POST /api/inbox/internal/create.
 * Creates inbox notifications that the desktop app displays.
 */
@Injectable()
export class InboxClient {
  private readonly logger = new Logger(InboxClient.name);
  private readonly gatewayUrl: string | undefined;
  private readonly internalKey: string | undefined;

  constructor(private readonly config: ConfigService) {
    this.gatewayUrl = this.config.get<string>('API_GATEWAY_URL');
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY');
  }

  isAvailable(): boolean {
    return Boolean(this.gatewayUrl && this.internalKey);
  }

  /**
   * Create a note (inbox notification) from a detected meeting action.
   * Mirrors createNotification but maps action fields to the notification payload.
   * Returns the created notification id.
   */
  async createNoteFromAction(input: {
    organizationId: string;
    userId: string;
    meetingId: string;
    title: string;
    body?: string;
    kind: string;
  }): Promise<{ id: string }> {
    const notification = await this.createNotification({
      userId: input.userId,
      organizationId: input.organizationId,
      type: 'TASK_CREATED',
      category: 'MEETING_SUMMARY',
      title: input.title,
      description: input.body,
      sourceType: 'MEETING',
      sourceId: input.meetingId,
      metadata: { kind: input.kind },
    });
    if (notification) {
      return { id: notification.id };
    }
    // Fallback synthetic id so callers always get a string
    return { id: `${input.meetingId}:${Date.now()}` };
  }

  async createNotification(
    input: CreateNotificationInput,
  ): Promise<InboxNotificationResponse | null> {
    if (!this.gatewayUrl || !this.internalKey) {
      this.logger.warn(
        'API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured, skipping inbox create',
      );
      return null;
    }

    const url = `${this.gatewayUrl}/api/inbox/internal/create`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.internalKey && { 'x-internal-key': this.internalKey }),
        },
        body: JSON.stringify({
          userId: input.userId,
          organizationId: input.organizationId,
          type: input.type,
          category: input.category,
          title: input.title,
          description: input.description,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          actionUrl: input.actionUrl,
          metadata: input.metadata,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        this.logger.error({
          code: 'INBOX_CREATE_UPSTREAM_ERROR',
          status: response.status,
          requestId: response.headers.get('x-request-id') ?? null,
          route: '/api/inbox',
        });
        return null;
      }

      const result = (await response.json()) as CreateNotificationResponse;
      if ('notification' in result) {
        return result.notification;
      }
      this.logger.debug(`Gateway inbox create did not emit immediately: ${JSON.stringify(result)}`);
      return null;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        this.logger.warn(`Gateway inbox create timeout after ${TIMEOUT}ms`);
      } else {
        this.logger.warn('Gateway inbox create failed', error);
      }
      return null;
    }
  }
}
