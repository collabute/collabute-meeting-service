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
 * Microsoft Teams message from Communication Service.
 * Teams uses a team -> channel hierarchy, so messages carry teamId.
 */
export interface TeamsMessage {
  id: string;
  text: string;
  userId?: string;
  userName?: string;
  teamId?: string;
  channelId: string;
  replyToId?: string;
  createdAt: string;
}

/**
 * Microsoft Teams channel (channel of a parent team).
 */
export interface TeamsChannel {
  id: string;
  teamId: string;
  teamName?: string;
  name: string;
  channelType: 'standard' | 'private' | 'shared';
  appInstalled: boolean;
}

/**
 * Microsoft Teams user (Azure AD member).
 */
export interface TeamsUser {
  id: string;
  displayName: string;
  email?: string;
  userPrincipalName?: string;
}

/**
 * Response types from Communication Service internal Teams API.
 * The Teams internal endpoints return thin payloads ({ messages }, { channels }, …);
 * the optional `error` is injected by `call()` on a non-OK response.
 */
export interface TeamsStatusResponse {
  isConnected: boolean;
  tenantName?: string | null;
  tenantId?: string | null;
  botInstalled?: boolean;
  error?: string;
}

export interface ImessageStatusResponse {
  isConnected: boolean;
  isEnabled: boolean;
  phoneNumberLast4?: string | null;
  error?: string;
}

export interface TeamsConversationsResponse {
  messages: TeamsMessage[];
  error?: string;
}

export interface TeamsSearchResponse {
  messages: TeamsMessage[];
  total: number;
  error?: string;
}

export interface TeamsChannelsResponse {
  channels: TeamsChannel[];
  error?: string;
}

export interface TeamsChannelInfoResponse {
  channel: TeamsChannel | null;
  error?: string;
}

export interface TeamsUsersResponse {
  users: TeamsUser[];
  error?: string;
}

export interface TeamsUserInfoResponse {
  user: TeamsUser | null;
  error?: string;
}

export interface TeamsThreadRepliesResponse {
  messages: TeamsMessage[];
  error?: string;
}

export interface TeamsSendMessageResponse {
  messageId: string | null;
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
export type DmPlatform = 'imessage' | 'slack' | 'teams';

/**
 * Payload for a direct message to a Collabute user. The comms-service resolves
 * userId -> platform identity. `blocks` is Slack Block Kit; `card` is a Teams
 * adaptive card. iMessage uses `text` only.
 */
export interface DirectMessagePayload {
  userId: string;
  text: string;
  blocks?: unknown[];
  card?: unknown;
  reason?:
    | 'after_meeting_announcement'
    | 'follow_up'
    | 'manual'
    | 'meeting_prep'
    | 'schedule_run'
    | 'schedule_run_failed';
}

/**
 * Response from POST /internal/{imessage,slack,teams}/dm. `delivered:false` (e.g.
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
   * Check whether the current user has iMessage enabled and connected.
   * iMessage is user-scoped, so a missing user id means the platform is not
   * selectable even if the organization has other communication integrations.
   */
  async getImessageConnectionStatus(ctx: ServiceCallContext): Promise<ImessageStatusResponse> {
    if (!ctx.userId) {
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

  // --- Microsoft Teams internal API ---

  /**
   * Check if Microsoft Teams is connected for an organization.
   * The Teams status endpoint reports `connected`; normalize to `isConnected`
   * so callers can treat Slack and Teams status uniformly.
   */
  async getTeamsConnectionStatus(ctx: ServiceCallContext): Promise<TeamsStatusResponse> {
    try {
      const response = await fetch(`${this.baseUrl}/internal/teams/status`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-organization-id': ctx.organizationId,
          ...(this.serviceKey && { 'x-internal-service-key': this.serviceKey }),
        },
      });

      if (!response.ok) {
        this.logger.warn('Teams internal status check returned non-OK response', {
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

      const data = (await response.json()) as {
        connected?: boolean;
        tenantName?: string | null;
        tenantId?: string | null;
        botInstalled?: boolean;
      };
      return {
        isConnected: data.connected === true,
        tenantName: data.tenantName ?? null,
        tenantId: data.tenantId ?? null,
        botInstalled: data.botInstalled ?? false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error('Failed to check Teams connection status', {
        organizationId: ctx.organizationId,
        message,
      });
      return { isConnected: false, error: message };
    }
  }

  /**
   * Get messages from a Teams channel.
   */
  async getTeamsConversations(
    ctx: ServiceCallContext,
    teamId: string,
    channelId: string,
    limit = 20,
  ): Promise<TeamsConversationsResponse> {
    const params = new URLSearchParams({
      teamId,
      channelId,
      limit: String(limit),
    });

    return this.call<TeamsConversationsResponse>(ctx, `/internal/teams/conversations?${params}`);
  }

  /**
   * Search Teams messages (served from the monitored-message buffer).
   */
  async searchTeamsMessages(
    ctx: ServiceCallContext,
    query: string,
    options?: { channelId?: string; limit?: number },
  ): Promise<TeamsSearchResponse> {
    const params = new URLSearchParams({ query });
    if (options?.channelId) params.append('channelId', options.channelId);
    if (options?.limit) params.append('limit', String(options.limit));

    return this.call<TeamsSearchResponse>(ctx, `/internal/teams/search?${params}`);
  }

  /**
   * List Teams channels (across the connected tenant's teams).
   */
  async listTeamsChannels(ctx: ServiceCallContext): Promise<TeamsChannelsResponse> {
    return this.call<TeamsChannelsResponse>(ctx, '/internal/teams/channels');
  }

  /**
   * Get a Teams channel's info.
   */
  async getTeamsChannelInfo(
    ctx: ServiceCallContext,
    teamId: string,
    channelId: string,
  ): Promise<TeamsChannelInfoResponse> {
    return this.call<TeamsChannelInfoResponse>(
      ctx,
      `/internal/teams/channels/${encodeURIComponent(teamId)}/${encodeURIComponent(channelId)}`,
    );
  }

  /**
   * List Teams users.
   */
  async listTeamsUsers(ctx: ServiceCallContext, limit = 100): Promise<TeamsUsersResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return this.call<TeamsUsersResponse>(ctx, `/internal/teams/users?${params}`);
  }

  /**
   * Get a Teams user's info.
   */
  async getTeamsUserInfo(ctx: ServiceCallContext, userId: string): Promise<TeamsUserInfoResponse> {
    return this.call<TeamsUserInfoResponse>(
      ctx,
      `/internal/teams/users/${encodeURIComponent(userId)}`,
    );
  }

  /**
   * Get replies in a Teams thread (replies to a root message).
   */
  async getTeamsThreadReplies(
    ctx: ServiceCallContext,
    teamId: string,
    channelId: string,
    messageId: string,
    limit = 50,
  ): Promise<TeamsThreadRepliesResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return this.call<TeamsThreadRepliesResponse>(
      ctx,
      `/internal/teams/threads/${encodeURIComponent(teamId)}/${encodeURIComponent(channelId)}/${encodeURIComponent(messageId)}?${params}`,
    );
  }

  /**
   * Send a Teams channel message (optionally as a reply to a root message).
   */
  async sendTeamsMessage(
    ctx: ServiceCallContext,
    channelId: string,
    text: string,
    replyToId?: string,
  ): Promise<TeamsSendMessageResponse> {
    return this.call<TeamsSendMessageResponse>(ctx, '/internal/teams/messages', {
      method: 'POST',
      body: JSON.stringify({ channelId, text, replyToId }),
    });
  }

  /**
   * Send a message from a detected meeting action.
   * POSTs to /internal/slack/messages mirroring the existing sendMessage method.
   * Returns a messageUrl built from the Slack message timestamp when available.
   */
  async sendMessageFromAction(input: {
    organizationId: string;
    userId: string;
    channel?: string;
    recipientName?: string;
    text: string;
  }): Promise<{ messageUrl?: string }> {
    try {
      const result = await this.call<SlackSendMessageResponse>(
        { organizationId: input.organizationId },
        '/internal/slack/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            channelId: input.channel,
            recipientName: input.recipientName,
            text: input.text,
          }),
        },
      );
      if (result.success && result.messageTs) {
        return {
          messageUrl: `https://slack.com/archives/${result.channelId}/p${result.messageTs.replace('.', '')}`,
        };
      }
      return {};
    } catch {
      return {};
    }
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
    const pathByPlatform: Record<DmPlatform, string> = {
      imessage: '/internal/imessage/dm',
      slack: '/internal/slack/dm',
      teams: '/internal/teams/dm',
    };
    const path = pathByPlatform[platform];
    const body =
      platform === 'slack'
        ? { userId: payload.userId, text: payload.text, blocks: payload.blocks }
        : platform === 'teams'
          ? { userId: payload.userId, text: payload.text, card: payload.card }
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
   * because it is the user's direct channel, then org-scoped Slack, then Teams.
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
      // fall through to Teams
    }

    try {
      const teams = await this.getTeamsConnectionStatus(ctx);
      if (teams.isConnected) {
        return 'teams';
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
