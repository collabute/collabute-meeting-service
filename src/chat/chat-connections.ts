import type { ChatService } from './chat.service';

/**
 * Whether the organization or user has an integration connected, and the
 * "connect it" responses tools return when it isn't. Split out of ChatService.
 */

export interface ConnectPromptOption {
  provider: string;
  name: string;
  /** False when the provider can't do this ask yet: shown, but not connectable. */
  supported?: boolean;
  note?: string;
}

// ============================================================================
// Integration Connection Status Checks
// ============================================================================

/**
 * Check if Gmail/Google OAuth is connected for a user
 */
export async function checkGmailConnection(
  svc: ChatService,
  userId: string,
): Promise<{ isConnected: boolean; error?: string }> {
  try {
    // Try to get access token - if null, not connected
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const internalKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl || !internalKey) {
      return { isConnected: false, error: 'Gateway not configured' };
    }

    const response = await fetch(`${gatewayUrl}/api/google-oauth/access-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-key': internalKey,
      },
      body: JSON.stringify({ userId }),
    });

    if (!response.ok) {
      return { isConnected: false, error: 'Failed to check Gmail status' };
    }

    const data = (await response.json()) as {
      accessToken: string | null;
      error?: string;
    };

    if (data.error === 'not_connected' || !data.accessToken) {
      return { isConnected: false };
    }

    return { isConnected: true };
  } catch (error) {
    svc.logger.error(`Failed to check Gmail connection: ${error}`);
    return { isConnected: false, error: 'Failed to check Gmail status' };
  }
}

/**
 * Check if Google Calendar is connected for a user
 */
export async function checkGoogleCalendarConnection(
  svc: ChatService,
  userId: string,
): Promise<{ isConnected: boolean; error?: string }> {
  return checkCalendarProviderConnection(svc, userId, 'google');
}

export async function checkOutlookCalendarConnection(
  svc: ChatService,
  userId: string,
): Promise<{ isConnected: boolean; error?: string }> {
  return checkCalendarProviderConnection(svc, userId, 'outlook');
}

export async function checkCalendarProviderConnection(
  svc: ChatService,
  userId: string,
  provider: 'google' | 'outlook',
): Promise<{ isConnected: boolean; error?: string }> {
  try {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const internalKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl || !internalKey) {
      return { isConnected: false, error: 'Gateway not configured' };
    }

    const endpoint =
      provider === 'outlook'
        ? `${gatewayUrl}/api/microsoft-oauth/access-token`
        : `${gatewayUrl}/api/google-oauth/access-token`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-key': internalKey,
      },
      body: JSON.stringify({ userId }),
    });

    if (!response.ok) {
      return {
        isConnected: false,
        error: `Failed to check ${provider} calendar status`,
      };
    }

    const data = (await response.json()) as {
      accessToken: string | null;
      error?: string;
    };

    if (data.error === 'not_connected' || !data.accessToken) {
      return { isConnected: false };
    }

    return { isConnected: true };
  } catch (error) {
    svc.logger.error(`Failed to check ${provider} calendar connection: ${error}`);
    return {
      isConnected: false,
      error: `Failed to check ${provider} calendar status`,
    };
  }
}

/**
 * Check if Slack is connected for an organization
 */
export async function checkSlackConnection(
  svc: ChatService,
  organizationId: string,
): Promise<{ isConnected: boolean; error?: string }> {
  try {
    // Use the communication service to check Slack connection
    const result = await svc.communicationService.getConnectionStatus({
      organizationId,
    });

    return { isConnected: result.isConnected, error: result.error };
  } catch (error) {
    svc.logger.error(`Failed to check Slack connection: ${error}`);
    return { isConnected: false, error: 'Failed to check Slack status' };
  }
}

export function createSlackUnavailableResponse<
  T extends { type: string } & Record<string, unknown>,
>(
  svc: ChatService,
  emptyResult: T,
  connectionStatus: { isConnected: boolean; error?: string },
): T | ReturnType<typeof createNotConnectedResponse> | null {
  if (connectionStatus.isConnected) {
    return null;
  }

  if (!connectionStatus.error) {
    return createNotConnectedResponse(emptyResult.type, 'SLACK');
  }

  return {
    ...emptyResult,
    error: svc.formatSlackConnectionError(connectionStatus.error),
  };
}

export function formatSlackConnectionError(error: string): string {
  if (error.includes('401')) {
    return 'Slack is connected, but Collabute could not verify it right now. Please try again shortly or contact support if it continues.';
  }

  return 'Slack is connected, but Collabute could not verify it right now. Please try again shortly or contact support if it continues.';
}

/**
 * Check if Vercel is connected for an organization
 */
export async function checkVercelConnection(
  svc: ChatService,
  organizationId: string,
): Promise<{ isConnected: boolean; defaultTeamId?: string; error?: string }> {
  try {
    const result = await svc.vercelMcp.getConnectionStatus({
      organizationId,
    });
    return {
      isConnected: result.isConnected,
      defaultTeamId: result.defaultTeamId,
    };
  } catch (error) {
    svc.logger.error(`Failed to check Vercel connection: ${error}`);
    return { isConnected: false, error: 'Failed to check Vercel status' };
  }
}

/**
 * Create a standard "not connected" response for tools
 */
export function createNotConnectedResponse(
  toolName: string,
  integrationType: 'GOOGLE' | 'OUTLOOK' | 'CALENDAR' | 'SLACK' | 'GMAIL' | 'VERCEL' | 'NOTION',
) {
  const integrationMetadata: Record<
    typeof integrationType,
    {
      provider: string;
      name: string;
      reason: string;
      requiredAction: string;
      scope?: string;
      /** Every provider that fits the ask, so the card can offer each one. */
      options?: ConnectPromptOption[];
    }
  > = {
    GOOGLE: {
      provider: 'google_calendar',
      name: 'Google Calendar',
      reason: 'not_connected',
      requiredAction: 'connect',
      scope: 'calendar.read',
    },
    OUTLOOK: {
      provider: 'outlook_calendar',
      name: 'Outlook Calendar',
      reason: 'not_connected',
      requiredAction: 'connect',
      scope: 'calendar.write',
      // Google Calendar is connected read-only, so it can't write events.
      options: [
        { provider: 'outlook_calendar', name: 'Outlook Calendar' },
        {
          provider: 'google_calendar',
          name: 'Google Calendar',
          supported: false,
          note: "Can't create events yet",
        },
      ],
    },
    CALENDAR: {
      provider: 'outlook_calendar',
      name: 'Outlook Calendar',
      reason: 'not_connected',
      requiredAction: 'connect',
      scope: 'calendar.read',
      options: [
        { provider: 'google_calendar', name: 'Google Calendar' },
        { provider: 'outlook_calendar', name: 'Outlook Calendar' },
      ],
    },
    SLACK: {
      provider: 'slack',
      name: 'Slack',
      reason: 'not_connected',
      requiredAction: 'connect',
      scope: 'slack',
    },
    GMAIL: {
      provider: 'gmail',
      name: 'Gmail',
      reason: 'setup_required',
      requiredAction: 'open_settings',
      scope: 'email',
    },
    VERCEL: {
      provider: 'vercel',
      name: 'Vercel',
      reason: 'not_connected',
      requiredAction: 'connect',
      scope: 'vercel',
    },
    NOTION: {
      provider: 'notion',
      name: 'Notion',
      reason: 'not_connected',
      requiredAction: 'connect',
      scope: 'notion',
    },
  };
  const metadata = integrationMetadata[integrationType];

  return {
    type: 'connect_prompt',
    notConnected: true,
    integrationType: metadata.provider,
    integrationName: metadata.name,
    reason: metadata.reason,
    requiredAction: metadata.requiredAction,
    scope: metadata.scope,
    ...(metadata.options ? { options: metadata.options } : {}),
    toolName,
    message: `I can help with that, but ${metadata.name} isn't connected yet. Connect it and I'll continue.`,
  };
}
