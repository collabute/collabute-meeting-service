import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface CreateNotificationInput {
  userId: string;
  organizationId: string;
  category?: 'MEETING_SUMMARY' | 'TICKET_UPDATE' | 'BLOCKER_ALERT' | 'AGENT_MESSAGES';
  type:
    | 'SUGGESTION_CREATED'
    | 'TASK_APPROVED'
    | 'TASK_UPDATED'
    | 'TASK_CREATED'
    | 'MEETING_COMPLETED'
    | 'MEETING_STARTING_SOON'
    | 'TRANSCRIPT_READY'
    | 'SYNC_COMPLETED'
    | 'ACTION_ITEM_DETECTED'
    | 'AGENT_MESSAGE';
  title: string;
  description?: string;
  sourceType?: 'MEETING' | 'SUGGESTION' | 'EXTERNAL_TASK' | 'SYSTEM' | 'AGENT';
  sourceId?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

type CreateNotificationResponse =
  | { notification: InboxNotificationResponse }
  | { queued: true; deliveryMode: 'BATCHED' }
  | { skipped: true; reason: string };

/** A message Flow leaves in the user's own inbox (Activity › Inbox). */
export interface FlowMessageInput {
  userId: string;
  organizationId: string;
  title: string;
  description?: string;
  actionUrl?: string;
  priority: 'normal' | 'high';
}

/** What the gateway did with a Flow message; `failed` covers config, HTTP and timeout errors. */
export type FlowMessageOutcome =
  | { status: 'created'; notification: InboxNotificationResponse }
  | { status: 'queued' }
  | { status: 'skipped'; reason: string }
  | { status: 'failed' };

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

  /**
   * Leave the user a message from Flow. The gateway files it under
   * AGENT_MESSAGES and skips it when the user turned agent messages off.
   */
  async notifyUserAsFlow(input: FlowMessageInput): Promise<FlowMessageOutcome> {
    const result = await this.postCreate({
      userId: input.userId,
      organizationId: input.organizationId,
      type: 'AGENT_MESSAGE',
      title: input.title,
      description: input.description,
      sourceType: 'AGENT',
      sourceId: 'flow',
      actionUrl: input.actionUrl,
      metadata: { agent: { id: 'flow', label: 'Flow' }, priority: input.priority },
    });
    if (!result) return { status: 'failed' };
    if ('notification' in result) return { status: 'created', notification: result.notification };
    if ('queued' in result) return { status: 'queued' };
    return { status: 'skipped', reason: result.reason };
  }

  async createNotification(
    input: CreateNotificationInput,
  ): Promise<InboxNotificationResponse | null> {
    const result = await this.postCreate(input);
    if (!result) return null;
    if ('notification' in result) {
      return result.notification;
    }
    this.logger.debug(`Gateway inbox create did not emit immediately: ${JSON.stringify(result)}`);
    return null;
  }

  private async postCreate(
    input: CreateNotificationInput,
  ): Promise<CreateNotificationResponse | null> {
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

      return (await response.json()) as CreateNotificationResponse;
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
