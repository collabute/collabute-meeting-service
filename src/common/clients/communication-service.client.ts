import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Slack message from Communication Service
 */
export interface SlackMessage {
  ts: string;
  text: string;
  userId?: string;
  userName?: string;
  channelId: string;
  channelName?: string;
  threadTs?: string;
  replyCount?: number;
  timestamp: string;
}

/**
 * Slack channel info
 */
export interface SlackChannelInfo {
  id: string;
  name: string;
  isPrivate: boolean;
  isMember: boolean;
  topic?: string;
  purpose?: string;
  memberCount?: number;
}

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

/**
 * Response types from Communication Service internal API
 */
export interface SlackConversationsResponse {
  type: 'slack_conversations';
  channelId: string;
  channelName?: string;
  messages: SlackMessage[];
  hasMore: boolean;
  error?: string;
}

export interface SlackSearchResponse {
  type: 'slack_search';
  query: string;
  messages: SlackMessage[];
  total: number;
  error?: string;
}

export interface SlackChannelsResponse {
  type: 'slack_channels';
  channels: SlackChannel[];
  channelCount?: number;
  readableChannelCount?: number;
  skippedChannelCount?: number;
  error?: string;
}

export interface SlackChannelInfoResponse {
  type: 'slack_channel_info';
  channel: SlackChannelInfo | null;
  error?: string;
}

export interface SlackUsersResponse {
  type: 'slack_users';
  users: SlackUser[];
  error?: string;
}

export interface SlackUserInfoResponse {
  type: 'slack_user_info';
  user: SlackUser | null;
  error?: string;
}

export interface SlackThreadRepliesResponse {
  type: 'slack_thread_replies';
  channelId: string;
  threadTs: string;
  messages: SlackMessage[];
  error?: string;
}

export interface SlackSendMessageResponse {
  type: 'slack_send_message';
  success: boolean;
  channelId: string;
  messageTs?: string;
  error?: string;
}

/**
 * Context for internal service calls
 */
export interface ServiceCallContext {
  organizationId: string;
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
 * Client for Communication Service internal Slack API.
 * Used by AI tools to access Slack data.
 */
@Injectable()
export class CommunicationServiceClient {
  private readonly logger = new Logger(CommunicationServiceClient.name);
  private readonly baseUrl: string;
  private readonly serviceKey: string | undefined;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl =
      this.configService.get<string>('COMMUNICATION_SERVICE_URL') ?? 'http://localhost:3003';
    this.serviceKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
  }

  /**
   * Check if Slack is connected for an organization
   */
  async getConnectionStatus(ctx: ServiceCallContext): Promise<SlackStatusResponse> {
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

  /**
   * Get messages from a Slack channel or DM
   */
  async getConversations(
    ctx: ServiceCallContext,
    channelId: string,
    limit = 20,
  ): Promise<SlackConversationsResponse> {
    const params = new URLSearchParams({
      channelId,
      limit: String(limit),
    });

    return this.call<SlackConversationsResponse>(ctx, `/internal/slack/conversations?${params}`);
  }

  /**
   * Search Slack messages
   */
  async searchMessages(
    ctx: ServiceCallContext,
    query: string,
    options?: { channelId?: string; limit?: number },
  ): Promise<SlackSearchResponse> {
    const params = new URLSearchParams({ query });
    if (options?.channelId) params.append('channelId', options.channelId);
    if (options?.limit) params.append('limit', String(options.limit));

    return this.call<SlackSearchResponse>(ctx, `/internal/slack/search?${params}`);
  }

  /**
   * List Slack channels
   */
  async listChannels(
    ctx: ServiceCallContext,
    includePrivate = true,
  ): Promise<SlackChannelsResponse> {
    const params = new URLSearchParams({
      includePrivate: String(includePrivate),
    });

    return this.call<SlackChannelsResponse>(ctx, `/internal/slack/channels?${params}`);
  }

  /**
   * Get Slack channel info
   */
  async getChannelInfo(
    ctx: ServiceCallContext,
    channelId: string,
  ): Promise<SlackChannelInfoResponse> {
    return this.call<SlackChannelInfoResponse>(
      ctx,
      `/internal/slack/channels/${encodeURIComponent(channelId)}`,
    );
  }

  /**
   * List Slack users
   */
  async listUsers(ctx: ServiceCallContext, limit = 100): Promise<SlackUsersResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return this.call<SlackUsersResponse>(ctx, `/internal/slack/users?${params}`);
  }

  /**
   * Get Slack user info
   */
  async getUserInfo(ctx: ServiceCallContext, userId: string): Promise<SlackUserInfoResponse> {
    return this.call<SlackUserInfoResponse>(
      ctx,
      `/internal/slack/users/${encodeURIComponent(userId)}`,
    );
  }

  /**
   * Get thread replies
   */
  async getThreadReplies(
    ctx: ServiceCallContext,
    channelId: string,
    threadTs: string,
    limit = 50,
  ): Promise<SlackThreadRepliesResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return this.call<SlackThreadRepliesResponse>(
      ctx,
      `/internal/slack/threads/${encodeURIComponent(channelId)}/${encodeURIComponent(threadTs)}?${params}`,
    );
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
   * Make HTTP call to Communication Service
   */
  private async call<T>(
    ctx: ServiceCallContext,
    path: string,
    options?: { method?: string; body?: string },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const method = options?.method ?? 'GET';

    this.logger.debug(`${method} ${path}`);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': ctx.organizationId,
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
