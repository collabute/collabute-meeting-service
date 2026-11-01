import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Slack channel (basic)
 */
export interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
  isMember: boolean;
}

/**
 * Slack user
 */
export interface SlackUser {
  id: string;
  name: string;
  realName?: string;
  email?: string;
  isBot: boolean;
  isDeleted: boolean;
  profile?: {
    displayName?: string;
    realName?: string;
    image72?: string;
  };
}

export interface SlackChannelsResponse {
  type: 'slack_channels';
  channels: SlackChannel[];
  channelCount?: number;
  readableChannelCount?: number;
  skippedChannelCount?: number;
  error?: string;
}

export interface SlackUsersResponse {
  type: 'slack_users';
  users: SlackUser[];
  error?: string;
}

export interface SlackSendMessageResponse {
  type: 'slack_send_message';
  success: boolean;
  /** The conversation the message landed in (a D… id when sent to a user). */
  channelId: string;
  messageTs?: string;
  /** A link to the message, when Slack provides one. */
  permalink?: string;
  error?: string;
}

export interface ImessageStatusResponse {
  isConnected: boolean;
  isEnabled: boolean;
  phoneNumberLast4?: string | null;
  error?: string;
}

/**
 * Context for internal service calls
 */
export interface ServiceCallContext {
  organizationId: string;
  userId?: string;
}

/** Platforms that can receive a direct-message briefing. */
export type DmPlatform = 'imessage' | 'slack';

/**
 * Payload for a direct message to a Collabute user. The comms-service resolves
 * userId -> platform identity. `blocks` is Slack Block Kit. iMessage uses
 * `text` only.
 */
export interface DirectMessagePayload {
  userId: string;
  text: string;
  blocks?: unknown[];
  reason?:
    | 'after_meeting_announcement'
    | 'follow_up'
    | 'manual'
    | 'meeting_prep'
    | 'schedule_run'
    | 'schedule_run_failed';
}

/**
 * Response from POST /internal/{imessage,slack}/dm. `delivered:false` (e.g.
 * reason:"no_identity") is a normal "platform unavailable" outcome, not an error.
 */
export interface DirectMessageResponse {
  delivered: boolean;
  channelId?: string;
  conversationId?: string;
  reason?: string;
}

/**
 * Response type for Slack connection status check
 */
export interface SlackStatusResponse {
  isConnected: boolean;
  workspaceName?: string;
  capabilities?: {
    canReadPublicChannels: boolean;
    canReadPrivateChannels: boolean;
  } | null;
  warnings?: string[];
  error?: string;
}

/**
 * The communication service's sends: iMessage and Slack direct messages, and a
 * Slack message the user confirmed (with the channel and people lists that
 * address it). Nothing here reads Slack content. With COMMUNICATION_SERVICE_URL
 * unset, every platform reports as not connected and nothing is sent.
 */
@Injectable()
export class CommunicationServiceClient {
  private readonly logger = new Logger(CommunicationServiceClient.name);
  private readonly baseUrl: string | null;
  private readonly serviceKey: string | undefined;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl = this.configService.get<string>('COMMUNICATION_SERVICE_URL')?.trim() || null;
    this.serviceKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
  }

  /**
   * Check whether the current user has iMessage enabled and connected.
   * iMessage is user-scoped, so a missing user id means the platform is not
   * selectable even if the organization has other communication integrations.
   */
  async getImessageConnectionStatus(ctx: ServiceCallContext): Promise<ImessageStatusResponse> {
    if (!ctx.userId || !this.baseUrl) {
      return { isConnected: false, isEnabled: false };
    }

    try {
      const params = new URLSearchParams({ userId: ctx.userId });
      const response = await fetch(`${this.baseUrl}/internal/imessage/status?${params}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': ctx.organizationId,
          'x-user-id': ctx.userId,
          ...(this.serviceKey && { 'x-internal-service-key': this.serviceKey }),
        },
      });

      if (!response.ok) {
        this.logger.warn('iMessage internal status check returned non-OK response', {
          organizationId: ctx.organizationId,
          status: response.status,
          statusText: response.statusText,
          hasInternalServiceKey: Boolean(this.serviceKey),
        });

        if (response.status === 404) {
          return { isConnected: false, isEnabled: false };
        }
        return {
          isConnected: false,
          isEnabled: false,
          error: `Service error: ${response.status}`,
        };
      }

      const data = (await response.json()) as {
        isConnected?: boolean;
        connected?: boolean;
        status?: string;
        isEnabled?: boolean;
        enabled?: boolean;
        userEnabled?: boolean;
        phoneNumberLast4?: string | null;
        error?: string;
      };
      const connected =
        data.isConnected === true || data.connected === true || data.status === 'connected';
      const enabled = data.isEnabled ?? data.userEnabled ?? data.enabled ?? true;

      return {
        isConnected: connected,
        isEnabled: enabled === true,
        phoneNumberLast4: data.phoneNumberLast4 ?? null,
        error: data.error,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error('Failed to check iMessage connection status', {
        organizationId: ctx.organizationId,
        message,
      });
      return { isConnected: false, isEnabled: false, error: message };
    }
  }

  /**
   * Check if Slack is connected for an organization
   */
  async getConnectionStatus(ctx: ServiceCallContext): Promise<SlackStatusResponse> {
    if (!this.baseUrl) return { isConnected: false };
    try {
      const response = await fetch(`${this.baseUrl}/internal/slack/status`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': ctx.organizationId,
          ...(this.serviceKey && { 'x-internal-service-key': this.serviceKey }),
        },
      });

      if (!response.ok) {
        this.logger.warn('Slack internal status check returned non-OK response', {
          organizationId: ctx.organizationId,
          status: response.status,
          statusText: response.statusText,
          hasInternalServiceKey: Boolean(this.serviceKey),
        });

        if (response.status === 404) {
          return { isConnected: false };
        }
        return {
          isConnected: false,
          error: `Service error: ${response.status}`,
        };
      }

      const data = (await response.json()) as SlackStatusResponse;
      this.logger.log('Slack internal status check completed', {
        organizationId: ctx.organizationId,
        isConnected: data.isConnected,
        hasError: Boolean(data.error),
        warningCount: data.warnings?.length ?? 0,
        canReadPublicChannels: data.capabilities?.canReadPublicChannels ?? null,
        canReadPrivateChannels: data.capabilities?.canReadPrivateChannels ?? null,
      });
      return data;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error('Failed to check Slack connection status', {
        organizationId: ctx.organizationId,
        message,
      });
      return { isConnected: false, error: message };
    }
  }

  /** Slack channels, only to address a message the user confirmed. */
  async listChannels(
    ctx: ServiceCallContext,
    includePrivate = true,
  ): Promise<SlackChannelsResponse> {
    const params = new URLSearchParams({
      includePrivate: String(includePrivate),
    });

    return this.call<SlackChannelsResponse>(ctx, `/internal/slack/channels?${params}`);
  }

  /** Slack people, only to address a message the user confirmed. */
  async listUsers(ctx: ServiceCallContext, limit = 100): Promise<SlackUsersResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return this.call<SlackUsersResponse>(ctx, `/internal/slack/users?${params}`);
  }

  /**
   * Send a Slack message
   */
  async sendMessage(
    ctx: ServiceCallContext,
    channelId: string,
    text: string,
    threadTs?: string,
  ): Promise<SlackSendMessageResponse> {
    return this.call<SlackSendMessageResponse>(ctx, '/internal/slack/messages', {
      method: 'POST',
      body: JSON.stringify({ channelId, text, threadTs }),
    });
  }

  /**
   * Send a direct message to a Collabute user on the given platform.
   * The comms-service resolves userId -> platform identity and sends via the
   * existing DM transport. Never throws: returns { delivered:false, reason } on
   * any failure or missing identity so the briefing orchestrator can skip soft.
   */
  async sendDirectMessageToUser(
    ctx: ServiceCallContext,
    payload: DirectMessagePayload,
    platform: DmPlatform,
  ): Promise<DirectMessageResponse> {
    if (!this.baseUrl) return { delivered: false, reason: 'not_configured' };
    const pathByPlatform: Record<DmPlatform, string> = {
      imessage: '/internal/imessage/dm',
      slack: '/internal/slack/dm',
    };
    const path = pathByPlatform[platform];
    const body =
      platform === 'slack'
        ? { userId: payload.userId, text: payload.text, blocks: payload.blocks }
        : { userId: payload.userId, text: payload.text, reason: payload.reason ?? 'manual' };

    try {
      const url = `${this.baseUrl}${path}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': ctx.organizationId,
          ...(ctx.userId && { 'x-user-id': ctx.userId }),
          ...(this.serviceKey && { 'x-internal-service-key': this.serviceKey }),
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        this.logger.warn(`${platform} DM returned non-OK response`, {
          organizationId: ctx.organizationId,
          status: response.status,
        });
        return { delivered: false, reason: `service_error_${response.status}` };
      }

      const data = (await response.json()) as Partial<DirectMessageResponse>;
      return {
        delivered: data.delivered === true,
        channelId: data.channelId,
        conversationId: data.conversationId,
        reason: data.reason,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to send ${platform} DM`, {
        organizationId: ctx.organizationId,
        message,
      });
      return { delivered: false, reason: 'connection_failed' };
    }
  }

  /**
   * Decide which platform to DM the user on. Prefer user-enabled iMessage first
   * because it is the user's direct channel, then org-scoped Slack.
   * If iMessage is missing or temporarily unavailable, keep falling back so
   * meeting briefings are not skipped unnecessarily. Never throws.
   */
  async pickDeliveryPlatform(ctx: ServiceCallContext): Promise<DmPlatform | null> {
    try {
      const imessage = await this.getImessageConnectionStatus(ctx);
      if (imessage.isConnected && imessage.isEnabled) {
        return 'imessage';
      }
    } catch {
      // fall through to organization-level transports
    }

    try {
      const slack = await this.getConnectionStatus(ctx);
      if (slack.isConnected) {
        return 'slack';
      }
    } catch {
      // no platform available
    }

    return null;
  }

  /**
   * Make HTTP call to Communication Service
   */
  private async call<T>(
    ctx: ServiceCallContext,
    path: string,
    options?: { method?: string; body?: string },
  ): Promise<T> {
    if (!this.baseUrl) {
      return { type: 'error', error: 'Communication service is not configured' } as T;
    }
    const url = `${this.baseUrl}${path}`;
    const method = options?.method ?? 'GET';

    this.logger.debug(`${method} ${path}`);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': ctx.organizationId,
          ...(ctx.userId && { 'x-user-id': ctx.userId }),
          ...(this.serviceKey && { 'x-internal-service-key': this.serviceKey }),
        },
        ...(options?.body && { body: options.body }),
      });

      if (!response.ok) {
        this.logger.error(`Communication service error: ${response.status} ${response.statusText}`);

        // Return error response based on expected type
        return {
          type: 'error',
          error: `Service error: ${response.status}`,
        } as T;
      }

      return (await response.json()) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Communication service call failed: ${message}`);

      return {
        type: 'error',
        error: `Connection failed: ${message}`,
      } as T;
    }
  }
}
