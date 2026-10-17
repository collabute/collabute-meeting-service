import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface CaldavAccountCredentials {
  id: string;
  serverUrl: string;
  principalUrl: string | null;
  calendarHomeUrl: string | null;
  username: string;
  password: string;
}

/**
 * Fetches decrypted CalDAV credentials from the gateway. Passwords stay in
 * memory for the duration of one sync and are never logged.
 */
@Injectable()
export class CaldavCredentialsClient {
  constructor(private readonly configService: ConfigService) {}

  async getAccounts(userId: string, accountId?: string): Promise<CaldavAccountCredentials[]> {
    const gatewayUrl = this.configService.get<string>('API_GATEWAY_URL');
    const internalKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!gatewayUrl || !internalKey) {
      throw new Error('API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured');
    }

    const response = await fetch(`${gatewayUrl}/api/caldav/credentials`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-key': internalKey,
      },
      body: JSON.stringify(accountId ? { userId, accountId } : { userId }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`CalDAV credentials request failed with status ${response.status}`);
    }
    const payload = (await response.json()) as { accounts?: CaldavAccountCredentials[] };
    return Array.isArray(payload.accounts) ? payload.accounts : [];
  }
}
