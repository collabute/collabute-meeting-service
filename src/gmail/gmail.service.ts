import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  GmailMessage,
  GmailSearchResult,
  GmailApiMessage,
  GmailApiListResponse,
  SendEmailPayload,
  SendEmailResult,
} from './gmail.types';

@Injectable()
export class GmailService {
  private readonly logger = new Logger(GmailService.name);
  private readonly gmailApiBase = 'https://gmail.googleapis.com/gmail/v1';

  constructor(private readonly configService: ConfigService) {}

  /**
   * Gets an access token from the gateway for a user
   */
  private async getAccessToken(userId: string): Promise<string | null> {
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const internalKey = this.configService.get('INTERNAL_SERVICE_KEY');

    if (!gatewayUrl || !internalKey) {
      this.logger.error(
        'API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured',
      );
      return null;
    }

    try {
      const response = await fetch(
        `${gatewayUrl}/api/google-oauth/access-token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-key': internalKey,
          },
          body: JSON.stringify({ userId }),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Gateway error for user ${userId}: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const data = (await response.json()) as {
        accessToken: string | null;
        error?: string;
      };

      if (!data.accessToken) {
        if (data.error === 'not_connected') {
          this.logger.debug(`No Gmail connection for user ${userId}`);
        } else {
          this.logger.warn(
            `No access token for user ${userId}: ${data.error ?? 'unknown'}`,
          );
        }
        return null;
      }

      return data.accessToken;
    } catch (error) {
      this.logger.error(
        `Failed to get access token for user ${userId}:`,
        error,
      );
      return null;
    }
  }

  /**
   * Search emails by query
   */
  async searchEmails(
    userId: string,
    query: string,
    maxResults = 10,
  ): Promise<GmailSearchResult> {
    const accessToken = await this.getAccessToken(userId);

    if (!accessToken) {
      return {
        messages: [],
        resultSizeEstimate: 0,
      };
    }

    try {
      const params = new URLSearchParams({
        q: query,
        maxResults: String(maxResults),
      });

      const listResponse = await fetch(
        `${this.gmailApiBase}/users/me/messages?${params}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );

      if (!listResponse.ok) {
        const errorText = await listResponse.text();
        this.logger.error(
          `Gmail list error: ${listResponse.status} - ${errorText}`,
        );
        return { messages: [], resultSizeEstimate: 0 };
      }

      const listData = (await listResponse.json()) as GmailApiListResponse;

      if (!listData.messages || listData.messages.length === 0) {
        return {
          messages: [],
          resultSizeEstimate: listData.resultSizeEstimate,
        };
      }

      // Fetch full message details in parallel
      const messagePromises = listData.messages.map((msg) =>
        this.getMessageDetails(accessToken, msg.id),
      );

      const messages = (await Promise.all(messagePromises)).filter(
        (m): m is GmailMessage => m !== null,
      );

      return {
        messages,
        nextPageToken: listData.nextPageToken,
        resultSizeEstimate: listData.resultSizeEstimate,
      };
    } catch (error) {
      this.logger.error(`Gmail search error:`, error);
      return { messages: [], resultSizeEstimate: 0 };
    }
  }

  /**
   * Get recent emails (last N days)
   */
  async getRecentEmails(
    userId: string,
    daysBack = 7,
    maxResults = 10,
  ): Promise<GmailSearchResult> {
    const query = `newer_than:${daysBack}d`;
    return this.searchEmails(userId, query, maxResults);
  }

  /**
   * Search emails related to a person
   */
  async getEmailsFromPerson(
    userId: string,
    email: string,
    maxResults = 10,
  ): Promise<GmailSearchResult> {
    const query = `from:${email} OR to:${email}`;
    return this.searchEmails(userId, query, maxResults);
  }

  /**
   * Search emails by subject
   */
  async getEmailsBySubject(
    userId: string,
    subject: string,
    maxResults = 10,
  ): Promise<GmailSearchResult> {
    const query = `subject:(${subject})`;
    return this.searchEmails(userId, query, maxResults);
  }

  /**
   * Get message details by ID
   */
  private async getMessageDetails(
    accessToken: string,
    messageId: string,
  ): Promise<GmailMessage | null> {
    try {
      const response = await fetch(
        `${this.gmailApiBase}/users/me/messages/${messageId}?format=full`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );

      if (!response.ok) {
        this.logger.warn(
          `Failed to fetch message ${messageId}: ${response.status}`,
        );
        return null;
      }

      const data = (await response.json()) as GmailApiMessage;
      return this.parseMessage(data);
    } catch (error) {
      this.logger.warn(`Error fetching message ${messageId}:`, error);
      return null;
    }
  }

  /**
   * Parse Gmail API message to our format
   */
  private parseMessage(apiMessage: GmailApiMessage): GmailMessage {
    const headers = apiMessage.payload.headers;
    const getHeader = (name: string): string =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ??
      '';

    const toHeader = getHeader('To');
    const toAddresses = toHeader
      ? toHeader.split(',').map((addr) => addr.trim())
      : [];

    // Extract body text
    let body = '';
    if (apiMessage.payload.body?.data) {
      body = this.decodeBase64(apiMessage.payload.body.data);
    } else if (apiMessage.payload.parts) {
      const textPart = apiMessage.payload.parts.find(
        (p) => p.mimeType === 'text/plain',
      );
      if (textPart?.body?.data) {
        body = this.decodeBase64(textPart.body.data);
      }
    }

    return {
      id: apiMessage.id,
      threadId: apiMessage.threadId,
      subject: getHeader('Subject'),
      from: getHeader('From'),
      to: toAddresses,
      date: new Date(parseInt(apiMessage.internalDate, 10)),
      snippet: apiMessage.snippet,
      body: body.slice(0, 1000), // Limit body size
    };
  }

  /**
   * Decode base64url encoded string
   */
  private decodeBase64(data: string): string {
    try {
      const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
      return Buffer.from(base64, 'base64').toString('utf-8');
    } catch {
      return '';
    }
  }

  /**
   * Encode string to base64url (Gmail API raw format)
   */
  private encodeBase64Url(data: string): string {
    const base64 = Buffer.from(data, 'utf-8').toString('base64');
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /**
   * Send an email via Gmail API
   */
  async sendEmail(
    userId: string,
    payload: SendEmailPayload,
  ): Promise<SendEmailResult | null> {
    const accessToken = await this.getAccessToken(userId);
    if (!accessToken) {
      return null;
    }

    const toLine = payload.to.join(', ');
    const ccLine = payload.cc?.length ? `Cc: ${payload.cc.join(', ')}` : '';
    const bccLine = payload.bcc?.length ? `Bcc: ${payload.bcc.join(', ')}` : '';

    const rfc2822 = [
      `From: ${payload.fromEmail}`,
      `To: ${toLine}`,
      ccLine,
      bccLine,
      `Subject: ${this.encodeRfc2822Header(payload.subject)}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      payload.body,
    ]
      .filter(Boolean)
      .join('\n');

    const raw = this.encodeBase64Url(rfc2822);

    try {
      const response = await fetch(
        `${this.gmailApiBase}/users/me/messages/send`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw }),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Gmail send error: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const data = (await response.json()) as { id: string; threadId: string };
      return { id: data.id, threadId: data.threadId };
    } catch (error) {
      this.logger.error('Gmail send error:', error);
      return null;
    }
  }

  /**
   * Encode header value for RFC 2822 (handle special chars, line length)
   */
  private encodeRfc2822Header(value: string): string {
    if (!/[\r\n]/.test(value)) {
      return value;
    }
    return value.replace(/\r?\n/g, ' ');
  }
}
