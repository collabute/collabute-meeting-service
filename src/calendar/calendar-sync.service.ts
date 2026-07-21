import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, gte, isNotNull, lte, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  calendarEvents,
  calendarSyncState,
  type CalendarEvent,
  type CalendarProvider,
} from '../database';
import { WebSocketService } from '../websocket/websocket.service';
import { CALENDAR_FRESHNESS } from './calendar.constants';
import { CalendarAvatarService } from './calendar-avatar.service';
import { CalendarCaptureOutboxRepository } from '../capture/persistence/calendar-capture-outbox.repository';
import { canonicalizeMeetingUrl } from '../capture/scheduler/capture-eligibility';
import type { CapturePlatform } from '../capture/contracts/capture.types';
import type { Database } from '../database/drizzle.service';
import type {
  CalendarAttendeeProfile,
  CalendarFreshnessStatus,
  CreateCalendarEventPayload,
  EnsureCalendarFreshOptions,
  GoogleCalendarEvent,
  GoogleCalendarListResponse,
  GoogleCalendarWebhookHeaders,
  MicrosoftCalendarWebhookPayload,
  MicrosoftGraphDeltaResponse,
  MicrosoftGraphEvent,
  SyncResult,
  UpdateCalendarEventPayload,
} from './calendar.types';

type CalendarSyncStateRecord = typeof calendarSyncState.$inferSelect;
type CalendarTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type WebhookAdmission =
  | { accepted: true; state: CalendarSyncStateRecord }
  | { accepted: false; reason: 'unknown' | 'disabled' | 'token' | 'resource' | 'identity' };
type UpsertCalendarEventResult = 'created' | 'updated' | 'deleted' | 'skipped';
type ProviderSyncResult = SyncResult & { syncToken?: string | null };

const CALENDAR_ACCESS_UNAVAILABLE_ERROR = 'calendar_unavailable';
const DISABLED_WATCH_STATUS = 'disabled';
const MAX_CONSECUTIVE_CALENDAR_ACCESS_ERRORS = 5;

interface CaptureMaterial {
  fingerprint: string;
  meetingUrl: string;
  meetingPlatform: CapturePlatform;
}

class CalendarAccessUnavailableError extends Error {
  constructor(provider: CalendarProvider, status: number) {
    super(`${CALENDAR_ACCESS_UNAVAILABLE_ERROR}: ${provider} calendar access denied (${status})`);
    this.name = 'CalendarAccessUnavailableError';
  }
}

@Injectable()
export class CalendarSyncService {
  private readonly logger = new Logger(CalendarSyncService.name);
  private readonly syncPromises = new Map<string, Promise<SyncResult>>();
  private readonly queuedWebhookSyncs = new Set<string>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly configService: ConfigService,
    private readonly wsService: WebSocketService,
    private readonly calendarAvatarService: CalendarAvatarService,
    private readonly captureOutbox: CalendarCaptureOutboxRepository,
  ) {}

  private async getAccessToken(
    userId: string,
    provider: CalendarProvider = 'google',
  ): Promise<string | null> {
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const internalKey = this.configService.get('INTERNAL_SERVICE_KEY');

    if (!gatewayUrl || !internalKey) {
      this.logger.error('API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured');
      return null;
    }

    try {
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
        const errorText = await response.text();
        this.logger.error(`Gateway error for user ${userId}: ${response.status} - ${errorText}`);
        return null;
      }

      const data = (await response.json()) as {
        accessToken: string | null;
        error?: string;
      };

      if (!data.accessToken) {
        if (data.error === 'not_connected') {
          this.logger.debug(`No ${provider} calendar connection for user ${userId}`);
        } else {
          this.logger.warn(
            `No ${provider} access token for user ${userId}: ${data.error ?? 'unknown'}`,
          );
        }
        return null;
      }

      return data.accessToken;
    } catch (error) {
      this.logger.error(`Failed to get ${provider} access token for user ${userId}:`, error);
      return null;
    }
  }

  private async getSyncState(
    userId: string,
    provider: CalendarProvider = 'google',
  ): Promise<CalendarSyncStateRecord | null> {
    const [state] = await this.drizzle.db
      .select()
      .from(calendarSyncState)
      .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)))
      .limit(1);

    return state ?? null;
  }

  private buildFreshnessStatus(
    syncState: CalendarSyncStateRecord | null,
    ensuredFreshAt?: Date | null,
  ): CalendarFreshnessStatus {
    return {
      lastSyncAt: syncState?.lastSyncAt?.toISOString() ?? null,
      lastWebhookAt: syncState?.lastWebhookAt?.toISOString() ?? null,
      watchExpiresAt: syncState?.watchExpiresAt?.toISOString() ?? null,
      watchStatus: syncState?.watchStatus ?? null,
      ensuredFreshAt: ensuredFreshAt?.toISOString() ?? null,
    };
  }

  async getFreshnessStatus(
    userId: string,
    provider: CalendarProvider = 'google',
  ): Promise<CalendarFreshnessStatus> {
    const syncState = await this.getSyncState(userId, provider);
    return this.buildFreshnessStatus(syncState, null);
  }

  private resolveWebhookAddress(provider: CalendarProvider): string | null {
    const explicitBaseUrl = this.configService.get('CALENDAR_WEBHOOK_BASE_URL');
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const appUrl = this.configService.get('APP_URL');
    const baseUrl = [explicitBaseUrl, gatewayUrl, appUrl].find((candidate) => {
      if (!candidate) return false;
      try {
        const url = new URL(candidate);
        return url.protocol === 'https:' && !url.hostname.endsWith('.railway.internal');
      } catch {
        return false;
      }
    });

    if (!baseUrl) return null;
    return `${baseUrl.replace(/\/$/, '')}/api/calendar/webhooks/${provider === 'outlook' ? 'microsoft' : 'google'}`;
  }

  private async updateSyncState(
    userId: string,
    provider: CalendarProvider,
    values: Partial<typeof calendarSyncState.$inferInsert>,
  ): Promise<CalendarSyncStateRecord> {
    const existing = await this.getSyncState(userId, provider);

    if (existing) {
      const [updated] = await this.drizzle.db
        .update(calendarSyncState)
        .set(values)
        .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)))
        .returning();
      return updated;
    }

    const [created] = await this.drizzle.db
      .insert(calendarSyncState)
      .values({
        userId,
        provider,
        ...values,
      })
      .returning();
    return created;
  }

  private async withActiveProviderConnection<T>(
    userId: string,
    organizationId: string,
    provider: CalendarProvider,
    operation: (tx: CalendarTransaction) => Promise<T>,
  ): Promise<T | null> {
    return this.drizzle.db.transaction(async (tx) => {
      const [state] = await tx
        .select()
        .from(calendarSyncState)
        .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)))
        .limit(1)
        .for('update');
      if (
        !state ||
        state.organizationId !== organizationId ||
        state.watchStatus === DISABLED_WATCH_STATUS
      ) {
        return null;
      }
      return operation(tx);
    });
  }

  private async finalizeActiveSyncState(
    userId: string,
    provider: CalendarProvider,
    values: Partial<typeof calendarSyncState.$inferInsert>,
  ): Promise<CalendarSyncStateRecord | null> {
    return this.drizzle.db.transaction(async (tx) => {
      const [state] = await tx
        .select()
        .from(calendarSyncState)
        .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)))
        .limit(1)
        .for('update');
      if (!state || state.watchStatus === DISABLED_WATCH_STATUS) return null;
      const [updated] = await tx
        .update(calendarSyncState)
        .set(values)
        .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)))
        .returning();
      return updated ?? null;
    });
  }

  private async disableProviderConnection(
    userId: string,
    organizationId: string,
    provider: CalendarProvider,
    now: Date,
  ): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      const [state] = await tx
        .select()
        .from(calendarSyncState)
        .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)))
        .limit(1)
        .for('update');
      if (!state || state.organizationId !== organizationId) {
        throw new Error(`Calendar disconnect tenant fence failed for ${provider}`);
      }
      await tx
        .update(calendarSyncState)
        .set({
          syncToken: null,
          nextSyncAt: null,
          watchChannelId: null,
          watchResourceId: null,
          watchResourceUri: null,
          watchVerificationToken: null,
          watchStatus: DISABLED_WATCH_STATUS,
          watchExpiresAt: null,
          watchLastError: 'integration_disconnected',
          updatedAt: now,
        })
        .where(
          and(
            eq(calendarSyncState.userId, userId),
            eq(calendarSyncState.provider, provider),
            eq(calendarSyncState.organizationId, organizationId),
          ),
        );
    });
  }

  private isWatchExpiringSoon(
    syncState: CalendarSyncStateRecord | null,
    now = new Date(),
  ): boolean {
    if (!syncState?.watchExpiresAt) return true;
    return (
      syncState.watchExpiresAt.getTime() - now.getTime() <= CALENDAR_FRESHNESS.watchRenewalBufferMs
    );
  }

  private async stopGoogleWatch(
    userId: string,
    accessToken?: string | null,
    syncState?: CalendarSyncStateRecord | null,
  ): Promise<void> {
    const state = syncState ?? (await this.getSyncState(userId, 'google'));
    if (!state?.watchChannelId || !state.watchResourceId) return;

    const token = accessToken ?? (await this.getAccessToken(userId));
    if (!token) {
      this.logger.warn(`Unable to stop Google watch for user ${userId}: missing access token`);
      return;
    }

    try {
      const response = await fetch('https://www.googleapis.com/calendar/v3/channels/stop', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: state.watchChannelId,
          resourceId: state.watchResourceId,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.warn(
          `Google Calendar watch stop failed for user ${userId}: ${response.status} - ${errorText}`,
        );
      }
    } catch (error) {
      this.logger.warn(`Failed to stop Google watch for user ${userId}:`, error);
    }
  }

  private async compensateGoogleWatch(
    accessToken: string,
    channelId: string,
    resourceId: string,
  ): Promise<void> {
    try {
      const response = await fetch('https://www.googleapis.com/calendar/v3/channels/stop', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ id: channelId, resourceId }),
      });
      if (!response.ok && response.status !== 404) {
        this.logger.warn(
          `Google Calendar compensating watch stop failed with status ${response.status}`,
        );
      }
    } catch {
      this.logger.warn('Google Calendar compensating watch stop failed');
    }
  }

  async registerGoogleWatch(
    userId: string,
    organizationId?: string,
  ): Promise<CalendarFreshnessStatus> {
    const accessToken = await this.getAccessToken(userId);
    if (!accessToken) {
      throw new Error('No valid access token');
    }

    const webhookAddress = this.resolveWebhookAddress('google');
    if (!webhookAddress) {
      throw new Error('Calendar webhook address is not configured');
    }

    const now = new Date();
    const existing = await this.getSyncState(userId, 'google');

    if (
      existing?.watchStatus === 'active' &&
      !this.isWatchExpiringSoon(existing, now) &&
      existing.watchChannelId &&
      existing.watchResourceId
    ) {
      return this.buildFreshnessStatus(existing, now);
    }

    if (existing?.watchChannelId && existing.watchResourceId) {
      await this.stopGoogleWatch(userId, accessToken, existing);
    }

    const channelId = randomUUID();
    const verificationToken = `${userId}:${randomUUID()}`;
    const expiration = now.getTime() + CALENDAR_FRESHNESS.webhookTtlSeconds * 1000;

    const response = await fetch(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events/watch',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: channelId,
          type: 'web_hook',
          address: webhookAddress,
          token: verificationToken,
          expiration,
        }),
      },
    );

    if (!response.ok) {
      const errorText = await response.text();
      await this.updateSyncState(userId, 'google', {
        organizationId: organizationId ?? existing?.organizationId ?? null,
        watchStatus: 'error',
        watchLastError: `register_failed:${response.status}:${errorText}`,
      });
      throw new Error(
        `Google Calendar watch registration failed: ${response.status} - ${errorText}`,
      );
    }

    const payload = (await response.json()) as {
      id: string;
      resourceId: string;
      resourceUri?: string;
      expiration?: string;
    };

    const updated = await this.finalizeActiveSyncState(userId, 'google', {
      organizationId: organizationId ?? existing?.organizationId ?? null,
      watchChannelId: payload.id,
      watchResourceId: payload.resourceId,
      watchResourceUri: payload.resourceUri ?? null,
      watchVerificationToken: verificationToken,
      watchStatus: 'active',
      watchExpiresAt: payload.expiration
        ? new Date(Number(payload.expiration))
        : new Date(expiration),
      watchLastRenewedAt: now,
      watchLastError: null,
    });
    if (!updated) {
      await this.compensateGoogleWatch(accessToken, payload.id, payload.resourceId);
      throw new Error('Google calendar connection disabled during watch registration');
    }

    this.logger.log(`Registered Google Calendar watch for user ${userId}`);
    return this.buildFreshnessStatus(updated, now);
  }

  private async stopOutlookWatch(
    userId: string,
    accessToken?: string | null,
    syncState?: CalendarSyncStateRecord | null,
  ): Promise<void> {
    const state = syncState ?? (await this.getSyncState(userId, 'outlook'));
    if (!state?.watchChannelId) return;

    const token = accessToken ?? (await this.getAccessToken(userId, 'outlook'));
    if (!token) {
      this.logger.warn(`Unable to stop Outlook subscription for user ${userId}: missing token`);
      return;
    }

    try {
      const response = await fetch(
        `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(state.watchChannelId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        },
      );

      if (!response.ok && response.status !== 404) {
        this.logger.warn(`Outlook subscription stop failed for user ${userId}: ${response.status}`);
      }
    } catch (error) {
      this.logger.warn(`Failed to stop Outlook subscription for user ${userId}:`, error);
    }
  }

  private async compensateOutlookWatch(accessToken: string, subscriptionId: string): Promise<void> {
    try {
      const response = await fetch(
        `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(subscriptionId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );
      if (!response.ok && response.status !== 404) {
        this.logger.warn(
          `Outlook compensating subscription stop failed with status ${response.status}`,
        );
      }
    } catch {
      this.logger.warn('Outlook compensating subscription stop failed');
    }
  }

  async registerOutlookWatch(
    userId: string,
    organizationId?: string,
  ): Promise<CalendarFreshnessStatus> {
    const accessToken = await this.getAccessToken(userId, 'outlook');
    if (!accessToken) {
      throw new Error('No valid access token');
    }

    const webhookAddress = this.resolveWebhookAddress('outlook');
    if (!webhookAddress) {
      throw new Error('Calendar webhook address is not configured');
    }

    const now = new Date();
    const existing = await this.getSyncState(userId, 'outlook');
    if (
      existing?.watchStatus === 'active' &&
      !this.isWatchExpiringSoon(existing, now) &&
      existing.watchChannelId
    ) {
      return this.buildFreshnessStatus(existing, now);
    }

    if (existing?.watchChannelId) {
      await this.stopOutlookWatch(userId, accessToken, existing);
    }

    const clientState = `${userId}:${randomUUID()}`;
    const expiration = new Date(now.getTime() + CALENDAR_FRESHNESS.outlookWebhookTtlSeconds * 1000);

    const response = await fetch('https://graph.microsoft.com/v1.0/subscriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        changeType: 'created,updated,deleted',
        notificationUrl: webhookAddress,
        resource: 'me/events',
        expirationDateTime: expiration.toISOString(),
        clientState,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      const hasCalendarAccessError = response.status === 401 || response.status === 403;
      await this.updateSyncState(userId, 'outlook', {
        organizationId: organizationId ?? existing?.organizationId ?? null,
        watchStatus: hasCalendarAccessError ? DISABLED_WATCH_STATUS : 'error',
        watchLastError: hasCalendarAccessError
          ? `${CALENDAR_ACCESS_UNAVAILABLE_ERROR}: outlook calendar access denied (${response.status})`
          : `register_failed:${response.status}:${errorText}`,
      });
      if (hasCalendarAccessError) {
        throw new CalendarAccessUnavailableError('outlook', response.status);
      }
      throw new Error(`Outlook Calendar subscription failed: ${response.status} - ${errorText}`);
    }

    const payload = (await response.json()) as {
      id: string;
      resource?: string;
      expirationDateTime?: string;
    };
    const updated = await this.finalizeActiveSyncState(userId, 'outlook', {
      organizationId: organizationId ?? existing?.organizationId ?? null,
      watchChannelId: payload.id,
      watchResourceId: payload.id,
      watchResourceUri: payload.resource ?? 'me/events',
      watchVerificationToken: clientState,
      watchStatus: 'active',
      watchExpiresAt: payload.expirationDateTime
        ? new Date(payload.expirationDateTime)
        : expiration,
      watchLastRenewedAt: now,
      watchLastError: null,
    });
    if (!updated) {
      await this.compensateOutlookWatch(accessToken, payload.id);
      throw new Error('Outlook calendar connection disabled during watch registration');
    }

    this.logger.log(`Registered Outlook Calendar subscription for user ${userId}`);
    return this.buildFreshnessStatus(updated, now);
  }

  async activateCalendarConnection(
    userId: string,
    organizationId?: string,
    provider: CalendarProvider = 'google',
  ): Promise<CalendarFreshnessStatus> {
    if (!organizationId) throw new Error('Calendar activation requires organization identity');
    await this.updateSyncState(userId, provider, {
      organizationId,
      watchStatus: null,
      watchLastError: null,
    });
    await this.syncUserCalendar(userId, organizationId, provider);
    return provider === 'outlook'
      ? this.registerOutlookWatch(userId, organizationId)
      : this.registerGoogleWatch(userId, organizationId);
  }

  async ensureFreshCalendar(
    userId: string,
    organizationId: string | undefined,
    options: EnsureCalendarFreshOptions,
  ): Promise<CalendarFreshnessStatus> {
    const now = new Date();
    const syncState = await this.getSyncState(userId);
    const lastSyncAt = syncState?.lastSyncAt?.getTime() ?? 0;
    const isStale = !syncState?.lastSyncAt || now.getTime() - lastSyncAt > options.maxStalenessMs;
    const shouldRenewWatch =
      options.renewWatch !== false && this.isWatchExpiringSoon(syncState, now);

    if (shouldRenewWatch) {
      try {
        await this.registerGoogleWatch(userId, organizationId);
      } catch (error) {
        this.logger.warn(
          `Watch renewal skipped during ${options.reason} for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (isStale) {
      await this.syncUserCalendar(userId, organizationId);
      return this.buildFreshnessStatus(await this.getSyncState(userId), new Date());
    }

    return this.buildFreshnessStatus(syncState, now);
  }

  async syncUserCalendar(
    userId: string,
    organizationId?: string,
    provider?: CalendarProvider,
  ): Promise<SyncResult> {
    const key = `${userId}:${provider ?? 'all'}`;
    const existing = this.syncPromises.get(key);
    if (existing) {
      return existing;
    }

    const promise = this.syncUserCalendarForProviders(userId, organizationId, provider).finally(
      () => {
        this.syncPromises.delete(key);
      },
    );
    this.syncPromises.set(key, promise);
    return promise;
  }

  private async syncUserCalendarForProviders(
    userId: string,
    organizationId?: string,
    provider?: CalendarProvider,
  ): Promise<SyncResult> {
    if (provider) {
      return this.syncUserCalendarInternal(userId, organizationId, provider);
    }

    const providers: CalendarProvider[] = [];
    const [googleToken, outlookToken] = await Promise.all([
      this.getAccessToken(userId, 'google'),
      this.getAccessToken(userId, 'outlook'),
    ]);

    if (googleToken) providers.push('google');
    if (outlookToken) providers.push('outlook');

    if (providers.length === 0) {
      return {
        synced: 0,
        created: 0,
        updated: 0,
        deleted: 0,
        errors: ['No valid access token'],
      };
    }

    const results = await Promise.all(
      providers.map((connectedProvider) =>
        this.syncUserCalendarInternal(userId, organizationId, connectedProvider),
      ),
    );

    return results.reduce<SyncResult>(
      (acc, item) => ({
        synced: acc.synced + item.synced,
        created: acc.created + item.created,
        updated: acc.updated + item.updated,
        deleted: acc.deleted + item.deleted,
        errors: [...acc.errors, ...item.errors],
        freshness: item.freshness ?? acc.freshness,
      }),
      { synced: 0, created: 0, updated: 0, deleted: 0, errors: [] },
    );
  }

  private async syncUserCalendarInternal(
    userId: string,
    organizationId: string | undefined,
    provider: CalendarProvider,
  ): Promise<SyncResult> {
    const result: SyncResult = {
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
    };

    const accessToken = await this.getAccessToken(userId, provider);
    if (!accessToken) {
      result.errors.push('No valid access token');
      result.freshness = await this.getFreshnessStatus(userId, provider);
      return result;
    }

    try {
      const syncState = await this.getSyncState(userId, provider);
      if (syncState?.watchStatus === DISABLED_WATCH_STATUS) {
        result.freshness = this.buildFreshnessStatus(syncState, null);
        return result;
      }
      const existingSyncToken = syncState?.syncToken ?? undefined;
      const syncResult =
        provider === 'outlook'
          ? await this.syncOutlookEvents(userId, organizationId, accessToken, existingSyncToken)
          : await this.syncGoogleEvents(userId, organizationId, accessToken, existingSyncToken);

      result.synced = syncResult.synced;
      result.created = syncResult.created;
      result.updated = syncResult.updated;
      result.deleted = syncResult.deleted;
      result.errors.push(...syncResult.errors);

      const now = new Date();
      const nextSync = new Date(now.getTime() + 2 * 60 * 60 * 1000);
      const updatedState = await this.finalizeActiveSyncState(userId, provider, {
        organizationId: organizationId ?? syncState?.organizationId ?? null,
        syncToken: syncResult.syncToken ?? null,
        lastSyncAt: now,
        nextSyncAt: nextSync,
        lastError: result.errors.length ? result.errors.join('; ') : null,
        consecutiveErrors: result.errors.length
          ? String(syncState ? this.getNextConsecutiveErrorCount(syncState) : 1)
          : '0',
      });

      if (!updatedState) {
        result.freshness = await this.getFreshnessStatus(userId, provider);
        return result;
      }

      if (this.isWatchExpiringSoon(updatedState, now)) {
        try {
          if (provider === 'outlook') {
            await this.registerOutlookWatch(userId, organizationId);
          } else {
            await this.registerGoogleWatch(userId, organizationId);
          }
        } catch (error) {
          this.logger.warn(
            `Failed to register ${provider} watch during sync for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      result.freshness = await this.getFreshnessStatus(userId, provider);
      this.logger.log(
        `Synced ${result.synced} ${provider} events for user ${userId} (created: ${result.created}, updated: ${result.updated}, deleted: ${result.deleted})`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      result.errors.push(message);
      this.logger.error(`${provider} calendar sync failed for user ${userId}: ${message}`);

      const existingState = await this.getSyncState(userId, provider);
      if (existingState) {
        const consecutiveErrors = this.getNextConsecutiveErrorCount(existingState);
        await this.drizzle.db
          .update(calendarSyncState)
          .set({
            organizationId: organizationId ?? existingState.organizationId ?? null,
            lastError: message,
            consecutiveErrors: String(consecutiveErrors),
            ...(this.shouldDisableCalendarProvider(message, consecutiveErrors)
              ? { watchStatus: DISABLED_WATCH_STATUS }
              : {}),
          })
          .where(
            and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)),
          );
      } else {
        await this.updateSyncState(userId, provider, {
          organizationId: organizationId ?? null,
          lastError: message,
          consecutiveErrors: '1',
          ...(this.shouldDisableCalendarProvider(message, 1)
            ? { watchStatus: DISABLED_WATCH_STATUS }
            : {}),
        });
      }

      result.freshness = await this.getFreshnessStatus(userId, provider);
    }

    return result;
  }

  private async syncGoogleEvents(
    userId: string,
    organizationId: string | undefined,
    accessToken: string,
    syncToken?: string,
  ): Promise<ProviderSyncResult> {
    const result: ProviderSyncResult = {
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
    };
    const events = await this.fetchGoogleCalendarEvents(accessToken, syncToken);

    for (const event of events.items) {
      try {
        const upserted = await this.upsertGoogleCalendarEvent(
          userId,
          organizationId,
          event,
          accessToken,
        );
        if (upserted === 'created') result.created++;
        if (upserted === 'updated') result.updated++;
        if (upserted === 'deleted') result.deleted++;
        if (upserted !== 'skipped') result.synced++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        result.errors.push(`Failed to process Google event ${event.id}: ${message}`);
      }
    }

    result.syncToken = events.nextSyncToken ?? null;
    return result;
  }

  private async syncOutlookEvents(
    userId: string,
    organizationId: string | undefined,
    accessToken: string,
    syncToken?: string,
  ): Promise<ProviderSyncResult> {
    const result: ProviderSyncResult = {
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
    };
    const events = await this.fetchOutlookCalendarEvents(accessToken, syncToken);

    for (const event of events.items) {
      try {
        const upserted = await this.upsertOutlookCalendarEvent(userId, organizationId, event);
        if (upserted === 'created') result.created++;
        if (upserted === 'updated') result.updated++;
        if (upserted === 'deleted') result.deleted++;
        if (upserted !== 'skipped') result.synced++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        result.errors.push(`Failed to process Outlook event ${event.id}: ${message}`);
      }
    }

    result.syncToken = events.deltaLink ?? syncToken ?? null;
    return result;
  }

  private async fetchGoogleCalendarEvents(
    accessToken: string,
    syncToken?: string,
  ): Promise<GoogleCalendarListResponse> {
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'true');

    if (syncToken) {
      url.searchParams.set('syncToken', syncToken);
    } else {
      const now = new Date();
      const lookbackStart = new Date(now.getTime() - 12 * 60 * 60 * 1000);
      const oneWeekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

      url.searchParams.set('timeMin', lookbackStart.toISOString());
      url.searchParams.set('timeMax', oneWeekLater.toISOString());
      url.searchParams.set('orderBy', 'startTime');
    }

    url.searchParams.set('maxResults', '100');

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();

      if (response.status === 410) {
        this.logger.warn('Sync token expired, performing full sync');
        return this.fetchGoogleCalendarEvents(accessToken);
      }

      throw new Error(`Google Calendar API error: ${response.status} - ${errorText}`);
    }

    return response.json() as Promise<GoogleCalendarListResponse>;
  }

  private async fetchOutlookCalendarEvents(
    accessToken: string,
    deltaLink?: string,
  ): Promise<{ items: MicrosoftGraphEvent[]; deltaLink?: string | null }> {
    let nextUrl = deltaLink;

    if (!nextUrl) {
      const now = new Date();
      const lookbackStart = new Date(now.getTime() - 12 * 60 * 60 * 1000);
      const oneWeekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const url = new URL('https://graph.microsoft.com/v1.0/me/calendarView/delta');
      url.searchParams.set('startDateTime', lookbackStart.toISOString());
      url.searchParams.set('endDateTime', oneWeekLater.toISOString());
      url.searchParams.set('$top', '100');
      nextUrl = url.toString();
    }

    const items: MicrosoftGraphEvent[] = [];
    let latestDeltaLink: string | null = null;
    let pageCount = 0;

    while (nextUrl && pageCount < 20) {
      pageCount++;
      const response = await fetch(nextUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Prefer: 'outlook.timezone="UTC"',
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        if (response.status === 410 && deltaLink) {
          this.logger.warn('Outlook delta token expired, performing full sync');
          return this.fetchOutlookCalendarEvents(accessToken);
        }
        if (response.status === 401 || response.status === 403) {
          throw new CalendarAccessUnavailableError('outlook', response.status);
        }
        throw new Error(`Microsoft Graph Calendar API error: ${response.status} - ${errorText}`);
      }

      const payload = (await response.json()) as MicrosoftGraphDeltaResponse;
      items.push(...(payload.value ?? []));
      nextUrl = payload['@odata.nextLink'];
      latestDeltaLink = payload['@odata.deltaLink'] ?? latestDeltaLink;
    }

    return { items, deltaLink: latestDeltaLink };
  }

  private async upsertGoogleCalendarEvent(
    userId: string,
    organizationId: string | undefined,
    event: GoogleCalendarEvent,
    accessToken: string,
  ): Promise<UpsertCalendarEventResult> {
    if (event.status === 'cancelled') {
      if (!organizationId) {
        throw new Error('Google calendar cancellation requires organization identity');
      }
      const result = await this.withActiveProviderConnection(userId, organizationId, 'google', () =>
        this.captureOutbox.cancelProviderEvent({
          userId,
          organizationId,
          provider: 'google',
          externalEventId: event.id,
          reason: 'PROVIDER_CANCELLED',
        }),
      );
      return result ? 'deleted' : 'skipped';
    }
    if (!organizationId) return 'skipped';

    const startTime = event.start.dateTime
      ? new Date(event.start.dateTime)
      : event.start.date
        ? new Date(event.start.date)
        : null;

    const endTime = event.end.dateTime
      ? new Date(event.end.dateTime)
      : event.end.date
        ? new Date(event.end.date)
        : null;

    if (!startTime || !endTime) {
      this.logger.warn(`Event ${event.id} has no valid start/end time`);
      return 'skipped';
    }

    const meetingUrl = this.extractMeetingUrl(event);
    const googleIdentity = event as GoogleCalendarEvent & {
      organizer?: { email?: string; displayName?: string; self?: boolean };
    };
    const selfAttendee = event.attendees?.find((attendee) => attendee.self);
    const organizerIsSelf = Boolean(googleIdentity.organizer?.self);
    const selfResponseStatus = selfAttendee?.responseStatus ?? null;
    const captureMaterial = this.captureMaterial({
      meetingUrl,
      startTime,
      endTime,
      organizerIsSelf,
      selfResponseStatus,
      eventStatus: event.status ?? 'confirmed',
    });
    const attendees = event.attendees?.map((a) => a.email) ?? [];
    const attendeeProfiles = await this.calendarAvatarService.enrichProfiles(
      userId,
      accessToken,
      event.attendees ?? [],
    );

    const baseEventData = {
      provider: 'google' as const,
      externalEventId: event.id,
      externalCalendarId: 'primary',
      title: event.summary || 'Untitled Event',
      description: event.description ?? null,
      startTime,
      endTime,
      meetingUrl,
      meetingPlatform: captureMaterial?.meetingPlatform ?? null,
      sourceUrl: event.htmlLink ?? null,
      organizerEmail: googleIdentity.organizer?.email?.trim().toLowerCase() ?? null,
      organizerDisplayName: googleIdentity.organizer?.displayName?.trim() ?? null,
      organizerIsSelf,
      selfAttendeeEmail: selfAttendee?.email?.trim().toLowerCase() ?? null,
      selfResponseStatus,
      attendees,
      location: event.location ?? null,
      lastSyncedAt: new Date(),
      organizationId,
      eventStatus: event.status ?? 'confirmed',
      isDismissed: false,
    };

    const eventDataWithProfiles = {
      ...baseEventData,
      attendeeProfiles,
    };

    return (
      (await this.withActiveProviderConnection(userId, organizationId, 'google', async (tx) => {
        const [existing] = await tx
          .select()
          .from(calendarEvents)
          .where(
            and(
              eq(calendarEvents.userId, userId),
              eq(calendarEvents.organizationId, organizationId),
              eq(calendarEvents.provider, 'google'),
              eq(calendarEvents.externalEventId, event.id),
            ),
          )
          .limit(1)
          .for('update');

        const now = new Date();
        const revival = Boolean(
          existing?.isDismissed && existing.eventStatus?.trim().toLowerCase() === 'cancelled',
        );
        const userDismissed = Boolean(existing?.isDismissed && !revival);
        const supportedMaterialChange = Boolean(
          captureMaterial &&
          !userDismissed &&
          (!existing || revival || existing.materialFingerprint !== captureMaterial.fingerprint),
        );
        const materialChange = supportedMaterialChange || revival;
        const materialVersion = existing
          ? existing.materialChangeVersion + (materialChange ? 1 : 0)
          : materialChange
            ? 1
            : 0;
        const materialData = {
          materialFingerprint: captureMaterial?.fingerprint ?? null,
          ...(materialChange
            ? {
                materialChangedAt: now,
                materialChangeVersion: materialVersion,
              }
            : {}),
        };
        if (existing) {
          const persistedEventData = userDismissed
            ? { ...eventDataWithProfiles, isDismissed: true }
            : eventDataWithProfiles;
          const persistedBaseEventData = userDismissed
            ? { ...baseEventData, isDismissed: true }
            : baseEventData;
          try {
            await tx
              .update(calendarEvents)
              .set({ ...persistedEventData, ...materialData })
              .where(
                and(
                  eq(calendarEvents.id, existing.id),
                  eq(calendarEvents.organizationId, organizationId),
                ),
              );
          } catch (error) {
            if (!this.isMissingAttendeeProfilesColumn(error)) throw error;
            this.logger.warn(
              'calendar_events.attendee_profiles is missing; saving events without attendee profile enrichment.',
            );
            await tx
              .update(calendarEvents)
              .set({ ...persistedBaseEventData, ...materialData })
              .where(
                and(
                  eq(calendarEvents.id, existing.id),
                  eq(calendarEvents.organizationId, organizationId),
                ),
              );
          }
          if (supportedMaterialChange) {
            await this.captureOutbox.reserveCalendarPlan(
              tx,
              { id: existing.id, organizationId, materialChangeVersion: materialVersion },
              now,
            );
          }
          return 'updated' as const;
        }

        let inserted: Array<{ id: string }>;
        try {
          inserted = await tx
            .insert(calendarEvents)
            .values({ ...eventDataWithProfiles, ...materialData, userId })
            .returning({ id: calendarEvents.id });
        } catch (error) {
          if (!this.isMissingAttendeeProfilesColumn(error)) throw error;
          this.logger.warn(
            'calendar_events.attendee_profiles is missing; saving events without attendee profile enrichment.',
          );
          inserted = await tx
            .insert(calendarEvents)
            .values({ ...baseEventData, ...materialData, userId })
            .returning({ id: calendarEvents.id });
        }
        if (supportedMaterialChange && inserted[0]) {
          await this.captureOutbox.reserveCalendarPlan(
            tx,
            { id: inserted[0].id, organizationId, materialChangeVersion: materialVersion },
            now,
          );
        }
        return 'created' as const;
      })) ?? 'skipped'
    );
  }

  private async upsertOutlookCalendarEvent(
    userId: string,
    organizationId: string | undefined,
    event: MicrosoftGraphEvent,
  ): Promise<UpsertCalendarEventResult> {
    if (event.isCancelled) {
      if (!organizationId) {
        throw new Error('Outlook calendar cancellation requires organization identity');
      }
      const result = await this.withActiveProviderConnection(
        userId,
        organizationId,
        'outlook',
        () =>
          this.captureOutbox.cancelProviderEvent({
            userId,
            organizationId,
            provider: 'outlook',
            externalEventId: event.id,
            reason: 'PROVIDER_CANCELLED',
          }),
      );
      return result ? 'deleted' : 'skipped';
    }
    if (!organizationId) return 'skipped';

    const startTime = this.parseMicrosoftGraphDateTime(event.start);
    const endTime = this.parseMicrosoftGraphDateTime(event.end);

    if (!startTime || !endTime || isNaN(startTime.getTime()) || isNaN(endTime.getTime())) {
      this.logger.warn(`Outlook event ${event.id} has no valid start/end time`);
      return 'skipped';
    }

    const attendees = this.getOutlookAttendeeEmails(event);
    const attendeeProfiles = this.getOutlookAttendeeProfiles(event);
    const outlookIdentity = event as MicrosoftGraphEvent & {
      isOrganizer?: boolean;
      organizer?: { emailAddress?: { address?: string; name?: string } };
      responseStatus?: { response?: string };
    };
    const meetingUrl = this.extractOutlookMeetingUrl(event);
    const organizerIsSelf = Boolean(outlookIdentity.isOrganizer);
    const selfResponseStatus = outlookIdentity.responseStatus?.response ?? null;
    const captureMaterial = this.captureMaterial({
      meetingUrl,
      startTime,
      endTime,
      organizerIsSelf,
      selfResponseStatus,
      eventStatus: 'confirmed',
    });
    const baseEventData = {
      provider: 'outlook' as const,
      externalEventId: event.id,
      externalCalendarId: 'primary',
      title: event.subject?.trim() || 'Untitled Event',
      description: event.body?.content ?? event.bodyPreview ?? null,
      startTime,
      endTime,
      meetingUrl,
      meetingPlatform: captureMaterial?.meetingPlatform ?? null,
      sourceUrl: event.webLink ?? null,
      organizerEmail:
        outlookIdentity.organizer?.emailAddress?.address?.trim().toLowerCase() ?? null,
      organizerDisplayName: outlookIdentity.organizer?.emailAddress?.name?.trim() ?? null,
      organizerIsSelf,
      selfAttendeeEmail: null,
      selfResponseStatus,
      attendees,
      location: event.location?.displayName ?? null,
      lastSyncedAt: new Date(),
      organizationId,
      eventStatus: 'confirmed',
      isDismissed: false,
    };

    const eventDataWithProfiles = {
      ...baseEventData,
      attendeeProfiles,
    };

    return (
      (await this.withActiveProviderConnection(userId, organizationId, 'outlook', async (tx) => {
        const [existing] = await tx
          .select()
          .from(calendarEvents)
          .where(
            and(
              eq(calendarEvents.userId, userId),
              eq(calendarEvents.organizationId, organizationId),
              eq(calendarEvents.provider, 'outlook'),
              eq(calendarEvents.externalEventId, event.id),
            ),
          )
          .limit(1)
          .for('update');
        const now = new Date();
        const revival = Boolean(
          existing?.isDismissed && existing.eventStatus?.trim().toLowerCase() === 'cancelled',
        );
        const userDismissed = Boolean(existing?.isDismissed && !revival);
        const supportedMaterialChange = Boolean(
          captureMaterial &&
          !userDismissed &&
          (!existing || revival || existing.materialFingerprint !== captureMaterial.fingerprint),
        );
        const materialChange = supportedMaterialChange || revival;
        const materialVersion = existing
          ? existing.materialChangeVersion + (materialChange ? 1 : 0)
          : materialChange
            ? 1
            : 0;
        const materialData = {
          materialFingerprint: captureMaterial?.fingerprint ?? null,
          ...(materialChange
            ? { materialChangedAt: now, materialChangeVersion: materialVersion }
            : {}),
        };
        if (existing) {
          const persistedEventData = userDismissed
            ? { ...eventDataWithProfiles, isDismissed: true }
            : eventDataWithProfiles;
          await tx
            .update(calendarEvents)
            .set({ ...persistedEventData, ...materialData })
            .where(
              and(
                eq(calendarEvents.id, existing.id),
                eq(calendarEvents.organizationId, organizationId),
              ),
            );
          if (supportedMaterialChange) {
            await this.captureOutbox.reserveCalendarPlan(
              tx,
              { id: existing.id, organizationId, materialChangeVersion: materialVersion },
              now,
            );
          }
          return 'updated' as const;
        }
        const inserted = await tx
          .insert(calendarEvents)
          .values({ ...eventDataWithProfiles, ...materialData, userId })
          .returning({ id: calendarEvents.id });
        if (supportedMaterialChange && inserted[0]) {
          await this.captureOutbox.reserveCalendarPlan(
            tx,
            { id: inserted[0].id, organizationId, materialChangeVersion: materialVersion },
            now,
          );
        }
        return 'created' as const;
      })) ?? 'skipped'
    );
  }

  private isMissingAttendeeProfilesColumn(error: unknown): boolean {
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

    return message.includes('attendee_profiles') && message.includes('column');
  }

  private captureMaterial(input: {
    meetingUrl: string | null;
    startTime: Date;
    endTime: Date;
    organizerIsSelf: boolean;
    selfResponseStatus: string | null;
    eventStatus: string | null;
  }): CaptureMaterial | null {
    if (!input.meetingUrl) return null;
    let platform: CapturePlatform;
    try {
      const hostname = new URL(input.meetingUrl).hostname.toLowerCase();
      platform = hostname === 'meet.google.com' ? 'GOOGLE_MEET' : 'ZOOM';
      const meetingUrl = canonicalizeMeetingUrl(input.meetingUrl, platform);
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            meetingUrl,
            meetingPlatform: platform,
            startTime: input.startTime.toISOString(),
            endTime: input.endTime.toISOString(),
            organizerIsSelf: input.organizerIsSelf,
            selfResponseStatus: input.selfResponseStatus?.trim().toLowerCase() ?? null,
            eventStatus: input.eventStatus?.trim().toLowerCase() ?? null,
          }),
        )
        .digest('hex');
      return { fingerprint, meetingUrl, meetingPlatform: platform };
    } catch {
      return null;
    }
  }

  private buildAttendeeProfiles(
    attendees: GoogleCalendarEvent['attendees'],
  ): CalendarAttendeeProfile[] {
    if (!attendees || attendees.length === 0) return [];

    return attendees
      .map((attendee) => ({
        email: attendee.email?.trim().toLowerCase() ?? '',
        displayName: attendee.displayName?.trim() || null,
        avatarUrl: null,
      }))
      .filter((attendee) => attendee.email.length > 0);
  }

  private getOutlookAttendeeEmails(event: MicrosoftGraphEvent): string[] {
    return (
      event.attendees
        ?.map((attendee) => attendee.emailAddress?.address?.trim().toLowerCase())
        .filter((email): email is string => Boolean(email)) ?? []
    );
  }

  private parseMicrosoftGraphDateTime(
    value: MicrosoftGraphEvent['start'] | MicrosoftGraphEvent['end'],
  ): Date | null {
    const dateTime = value?.dateTime?.trim();
    if (!dateTime) return null;

    const normalizedDateTime = dateTime.replace(/\.(\d{3})\d*(?=Z|[+-]\d{2}:?\d{2}|$)/, '.$1');
    const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalizedDateTime);
    const isUtc = value?.timeZone?.toUpperCase() === 'UTC';
    const parsed = new Date(hasOffset || !isUtc ? normalizedDateTime : `${normalizedDateTime}Z`);

    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private getOutlookAttendeeProfiles(event: MicrosoftGraphEvent): CalendarAttendeeProfile[] {
    return (
      event.attendees?.flatMap((attendee): CalendarAttendeeProfile[] => {
        const email = attendee.emailAddress?.address?.trim().toLowerCase();
        if (!email) return [];

        return [
          {
            email,
            displayName: attendee.emailAddress?.name?.trim() || null,
            avatarUrl: null as string | null,
          },
        ];
      }) ?? []
    );
  }

  private extractMeetingUrl(event: GoogleCalendarEvent): string | null {
    if (event.hangoutLink) {
      return event.hangoutLink;
    }

    if (event.conferenceData?.entryPoints) {
      const videoEntry = event.conferenceData.entryPoints.find(
        (ep) => ep.entryPointType === 'video',
      );
      if (videoEntry?.uri) {
        return videoEntry.uri;
      }
    }

    if (event.location) {
      const urlMatch = event.location.match(
        /https?:\/\/([\w.-]+\.)?zoom\.us\/[^\s]+|https?:\/\/teams\.microsoft\.com\/[^\s]+/i,
      );
      if (urlMatch) {
        return urlMatch[0];
      }
    }

    if (event.description) {
      const urlMatch = event.description.match(
        /https?:\/\/([\w.-]+\.)?zoom\.us\/j\/[^\s<"]+|https?:\/\/meet\.google\.com\/[^\s<"]+|https?:\/\/teams\.microsoft\.com\/[^\s<"]+/i,
      );
      if (urlMatch) {
        return urlMatch[0];
      }
    }

    return null;
  }

  private extractOutlookMeetingUrl(event: MicrosoftGraphEvent): string | null {
    if (event.onlineMeeting?.joinUrl) {
      return event.onlineMeeting.joinUrl;
    }

    const haystack = [
      event.location?.displayName,
      event.body?.content,
      event.bodyPreview,
      event.webLink,
    ]
      .filter((value): value is string => Boolean(value))
      .join('\n');

    const urlMatch = haystack.match(
      /https?:\/\/teams\.microsoft\.com\/[^\s<"]+|https?:\/\/([\w.-]+\.)?zoom\.us\/[^\s<"]+|https?:\/\/meet\.google\.com\/[^\s<"]+/i,
    );

    return urlMatch?.[0] ?? null;
  }

  async getUpcomingEvents(userId: string, minutesAhead: number = 60): Promise<CalendarEvent[]> {
    const validMinutes =
      typeof minutesAhead === 'number' && !isNaN(minutesAhead) && minutesAhead > 0
        ? minutesAhead
        : 60;

    const now = new Date();
    const cutoff = new Date(now.getTime() + validMinutes * 60 * 1000);

    const events = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          // Include meetings already in progress as well as ones that start before the cutoff.
          gte(calendarEvents.endTime, now),
          lte(calendarEvents.startTime, cutoff),
          eq(calendarEvents.isDismissed, false),
        ),
      )
      .orderBy(calendarEvents.startTime);

    this.logger.debug(
      `Found ${events.length} upcoming events for user ${userId} (next ${validMinutes} minutes)`,
    );

    return this.dedupeCalendarEvents(events);
  }

  async forceFullSync(userId: string, provider?: CalendarProvider): Promise<void> {
    if (provider) {
      await this.updateSyncState(userId, provider, { syncToken: null });
    } else {
      await Promise.all([
        this.updateSyncState(userId, 'google', { syncToken: null }),
        this.updateSyncState(userId, 'outlook', { syncToken: null }),
      ]);
    }
    this.logger.log(
      `Cleared ${provider ?? 'all'} calendar sync token for user ${userId}, next sync will be full`,
    );
  }

  async getUsersNeedingSync(): Promise<
    Array<{ userId: string; organizationId: string | null; provider: CalendarProvider }>
  > {
    const now = new Date();

    return this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        organizationId: calendarSyncState.organizationId,
        provider: calendarSyncState.provider,
      })
      .from(calendarSyncState)
      .where(
        and(
          sql`${calendarSyncState.watchStatus} IS DISTINCT FROM ${DISABLED_WATCH_STATUS}`,
          or(
            lte(calendarSyncState.nextSyncAt, now),
            and(
              isNotNull(calendarSyncState.watchExpiresAt),
              lte(
                calendarSyncState.watchExpiresAt,
                new Date(now.getTime() + CALENDAR_FRESHNESS.watchRenewalBufferMs),
              ),
            ),
          ),
        ),
      );
  }

  private getNextConsecutiveErrorCount(syncState: CalendarSyncStateRecord): number {
    const current = Number.parseInt(syncState.consecutiveErrors ?? '0', 10);
    return Number.isFinite(current) ? current + 1 : 1;
  }

  private shouldDisableCalendarProvider(message: string, consecutiveErrors: number): boolean {
    return (
      message.includes(CALENDAR_ACCESS_UNAVAILABLE_ERROR) &&
      consecutiveErrors >= MAX_CONSECUTIVE_CALENDAR_ACCESS_ERRORS
    );
  }

  async getTrackedUsers(): Promise<
    Array<{ userId: string; organizationId: string | null; provider: CalendarProvider }>
  > {
    return this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        organizationId: calendarSyncState.organizationId,
        provider: calendarSyncState.provider,
      })
      .from(calendarSyncState);
  }

  async dismissEvent(eventId: string, userId: string): Promise<boolean> {
    const result = await this.drizzle.db
      .update(calendarEvents)
      .set({ isDismissed: true })
      .where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)));

    return (result.rowCount ?? 0) > 0;
  }

  async getEventsForDate(userId: string, date?: Date): Promise<CalendarEvent[]> {
    const targetDate = date && !isNaN(date.getTime()) ? date : new Date();

    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);

    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);

    const events = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          gte(calendarEvents.startTime, startOfDay),
          lte(calendarEvents.startTime, endOfDay),
        ),
      )
      .orderBy(calendarEvents.startTime);

    this.logger.debug(
      `Found ${events.length} events for user ${userId} on ${targetDate.toDateString()}`,
    );

    return this.dedupeCalendarEvents(events);
  }

  private dedupeCalendarEvents(events: CalendarEvent[]): CalendarEvent[] {
    const seen = new Set<string>();
    const deduped: CalendarEvent[] = [];

    for (const event of events) {
      const meetingKey = event.meetingUrl?.trim().toLowerCase();
      const attendees = new Set((event.attendees ?? []).map((attendee) => attendee.toLowerCase()));
      const attendeeKey = Array.from(attendees).sort().slice(0, 5).join(',');
      const timeBucket = Math.round(event.startTime.getTime() / (2 * 60 * 1000));
      const fuzzyKey = [event.title.trim().toLowerCase(), timeBucket, attendeeKey].join(':');
      const key = meetingKey ? `url:${meetingKey}` : `fuzzy:${fuzzyKey}`;

      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(event);
    }

    return deduped;
  }

  async createEvent(
    userId: string,
    payload: CreateCalendarEventPayload,
  ): Promise<MicrosoftGraphEvent | null> {
    if ((payload.provider ?? 'outlook') !== 'outlook') {
      this.logger.warn('Calendar writes are only enabled for Outlook');
      return null;
    }

    const accessToken = await this.getAccessToken(userId, 'outlook');
    if (!accessToken) {
      this.logger.warn(`No Outlook access token for user ${userId}, cannot create event`);
      return null;
    }

    const startDate = new Date(payload.startTime);
    const endDate = new Date(payload.endTime);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      this.logger.error('Invalid start or end time for calendar event');
      return null;
    }

    const body = {
      subject: payload.title,
      body: payload.description
        ? {
            contentType: 'text',
            content: payload.description,
          }
        : undefined,
      location: payload.location ? { displayName: payload.location } : undefined,
      start: {
        dateTime: startDate.toISOString(),
        timeZone: 'UTC',
      },
      end: {
        dateTime: endDate.toISOString(),
        timeZone: 'UTC',
      },
      attendees:
        payload.attendees?.length && payload.attendees.length > 0
          ? payload.attendees
              .map((email) => ({
                emailAddress: { address: email.trim() },
                type: 'required',
              }))
              .filter((attendee) => attendee.emailAddress.address)
          : undefined,
    };

    try {
      const response = await fetch('https://graph.microsoft.com/v1.0/me/events', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Outlook Calendar create event failed: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const created = (await response.json()) as MicrosoftGraphEvent;
      await this.upsertOutlookCalendarEvent(userId, undefined, created);
      this.logger.log(`Created Outlook calendar event ${created.id} for user ${userId}`);
      return created;
    } catch (error) {
      this.logger.error(`Failed to create Outlook calendar event: ${error}`);
      return null;
    }
  }

  async updateEvent(
    userId: string,
    externalEventId: string,
    payload: UpdateCalendarEventPayload,
  ): Promise<MicrosoftGraphEvent | null> {
    if ((payload.provider ?? 'outlook') !== 'outlook') {
      this.logger.warn('Calendar writes are only enabled for Outlook');
      return null;
    }

    const accessToken = await this.getAccessToken(userId, 'outlook');
    if (!accessToken) {
      this.logger.warn(`No Outlook access token for user ${userId}, cannot update event`);
      return null;
    }

    const body: Record<string, unknown> = {};
    if (payload.title !== undefined) body.subject = payload.title;
    if (payload.description !== undefined) {
      body.body = {
        contentType: 'text',
        content: payload.description,
      };
    }
    if (payload.location !== undefined) body.location = { displayName: payload.location };
    if (payload.startTime !== undefined) {
      const startDate = new Date(payload.startTime);
      if (!isNaN(startDate.getTime())) {
        body.start = { dateTime: startDate.toISOString(), timeZone: 'UTC' };
      }
    }
    if (payload.endTime !== undefined) {
      const endDate = new Date(payload.endTime);
      if (!isNaN(endDate.getTime())) {
        body.end = { dateTime: endDate.toISOString(), timeZone: 'UTC' };
      }
    }
    if (payload.attendees !== undefined) {
      body.attendees =
        payload.attendees.length > 0
          ? payload.attendees
              .map((email) => ({
                emailAddress: { address: email.trim() },
                type: 'required',
              }))
              .filter((attendee) => attendee.emailAddress.address)
          : [];
    }

    if (Object.keys(body).length === 0) {
      this.logger.warn('No valid fields to update');
      return null;
    }

    try {
      const response = await fetch(
        `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(externalEventId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Outlook Calendar update event failed: ${response.status} - ${errorText}`,
        );
        return null;
      }

      const updated = (await response.json()) as MicrosoftGraphEvent;
      await this.upsertOutlookCalendarEvent(userId, undefined, updated);
      this.logger.log(`Updated Outlook calendar event ${updated.id} for user ${userId}`);
      return updated;
    } catch (error) {
      this.logger.error(`Failed to update Outlook calendar event: ${error}`);
      return null;
    }
  }

  async getEventById(userId: string, eventId: string): Promise<CalendarEvent | null> {
    const [event] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)))
      .limit(1);

    return event ?? null;
  }

  private async admitWebhook(input: {
    provider: CalendarProvider;
    channelId: string;
    verificationToken?: string;
    resourceId?: string;
    resourceUri?: string;
  }): Promise<WebhookAdmission> {
    return this.drizzle.db.transaction(async (tx) => {
      const [state] = await tx
        .select()
        .from(calendarSyncState)
        .where(
          and(
            eq(calendarSyncState.provider, input.provider),
            eq(calendarSyncState.watchChannelId, input.channelId),
          ),
        )
        .limit(1)
        .for('update');
      if (!state) return { accepted: false, reason: 'unknown' };
      if (state.watchStatus === DISABLED_WATCH_STATUS) {
        return { accepted: false, reason: 'disabled' };
      }
      if (!state.organizationId) return { accepted: false, reason: 'identity' };
      if (!input.verificationToken || state.watchVerificationToken !== input.verificationToken) {
        return { accepted: false, reason: 'token' };
      }
      if (input.resourceId && state.watchResourceId !== input.resourceId) {
        return { accepted: false, reason: 'resource' };
      }

      const [updated] = await tx
        .update(calendarSyncState)
        .set({
          lastWebhookAt: new Date(),
          watchResourceUri: input.resourceUri ?? state.watchResourceUri ?? null,
          watchLastError: null,
        })
        .where(
          and(
            eq(calendarSyncState.id, state.id),
            eq(calendarSyncState.userId, state.userId),
            eq(calendarSyncState.provider, input.provider),
            sql`${calendarSyncState.watchStatus} is distinct from ${DISABLED_WATCH_STATUS}`,
          ),
        )
        .returning();
      if (!updated) return { accepted: false, reason: 'disabled' };
      return { accepted: true, state: updated };
    });
  }

  async handleGoogleWebhookNotification(
    headers: GoogleCalendarWebhookHeaders,
  ): Promise<{ accepted: boolean; queued: boolean; userId?: string }> {
    if (!headers.channelId || !headers.resourceId) {
      this.logger.warn('Google Calendar webhook missing channel/resource identifiers');
      return { accepted: false, queued: false };
    }

    const admission = await this.admitWebhook({
      provider: 'google',
      channelId: headers.channelId,
      verificationToken: headers.channelToken,
      resourceId: headers.resourceId,
      resourceUri: headers.resourceUri,
    });
    if (!admission.accepted) {
      if (admission.reason === 'unknown') {
        this.logger.warn(`Unknown Google Calendar watch channel received: ${headers.channelId}`);
      } else {
        this.logger.warn(`Rejected Google Calendar webhook: ${admission.reason}`);
      }
      return { accepted: false, queued: false };
    }
    const syncState = admission.state;

    const queued = this.queueWebhookSync(
      syncState.userId,
      syncState.organizationId ?? undefined,
      headers.resourceState,
    );

    return { accepted: true, queued, userId: syncState.userId };
  }

  async handleMicrosoftWebhookNotification(
    payload: MicrosoftCalendarWebhookPayload,
  ): Promise<{ success: boolean; queued: boolean }> {
    const notifications = payload.value ?? [];
    let queued = false;

    for (const notification of notifications) {
      if (!notification.subscriptionId) continue;

      const admission = await this.admitWebhook({
        provider: 'outlook',
        channelId: notification.subscriptionId,
        verificationToken: notification.clientState,
        resourceUri: notification.resource,
      });
      if (!admission.accepted) {
        if (admission.reason === 'unknown') {
          this.logger.warn(`Unknown Outlook subscription received: ${notification.subscriptionId}`);
        } else {
          this.logger.warn(`Rejected Outlook webhook: ${admission.reason}`);
        }
        continue;
      }
      const syncState = admission.state;

      queued =
        this.queueWebhookSync(syncState.userId, syncState.organizationId ?? undefined, {
          provider: 'outlook',
          fullSync: notification.changeType === 'deleted',
        }) || queued;
    }

    return { success: notifications.length > 0, queued };
  }

  private queueWebhookSync(
    userId: string,
    organizationId: string | undefined,
    input?: string | { provider?: CalendarProvider; fullSync?: boolean },
  ): boolean {
    const provider =
      typeof input === 'object' && input?.provider
        ? input.provider
        : ('google' as CalendarProvider);
    const fullSync = typeof input === 'string' ? input === 'not_exists' : Boolean(input?.fullSync);
    const queueKey = `${userId}:${provider}`;

    if (this.queuedWebhookSyncs.has(queueKey)) {
      return false;
    }

    this.queuedWebhookSyncs.add(queueKey);

    setTimeout(() => {
      void (async () => {
        const startedAt = new Date();
        try {
          this.wsService.emitCalendarWatchSyncStarted(userId, {
            userId,
            reason: 'webhook',
            startedAt: startedAt.toISOString(),
          });

          if (fullSync) {
            await this.forceFullSync(userId, provider);
          }

          const result = await this.syncUserCalendar(userId, organizationId, provider);
          this.wsService.emitCalendarWatchSyncCompleted(userId, {
            userId,
            reason: 'webhook',
            startedAt: startedAt.toISOString(),
            completedAt: new Date().toISOString(),
            created: result.created,
            updated: result.updated,
            deleted: result.deleted,
            skipped: Math.max(0, result.synced - result.created - result.updated - result.deleted),
          });
        } catch (error) {
          this.logger.error(
            `Webhook-triggered calendar sync failed for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          this.queuedWebhookSyncs.delete(queueKey);
        }
      })();
    }, 0);

    return true;
  }

  async cleanupUserCalendarData(userId: string, provider?: CalendarProvider): Promise<void> {
    const providers: CalendarProvider[] = provider ? [provider] : ['google', 'outlook'];

    for (const calendarProvider of providers) {
      const syncState = await this.getSyncState(userId, calendarProvider);
      if (!syncState?.organizationId) {
        throw new Error(
          `Calendar disconnect requires organization identity for ${calendarProvider}`,
        );
      }
      await this.disableProviderConnection(
        userId,
        syncState.organizationId,
        calendarProvider,
        new Date(),
      );
      if (calendarProvider === 'outlook') {
        await this.stopOutlookWatch(userId, undefined, syncState);
      } else {
        await this.stopGoogleWatch(userId, undefined, syncState);
      }

      await this.captureOutbox.cancelProviderEvents({
        userId,
        organizationId: syncState.organizationId,
        provider: calendarProvider,
        reason: 'INTEGRATION_DISCONNECTED',
      });
    }

    this.logger.log(`Cleaned up ${provider ?? 'all'} calendar data for user ${userId}`);
  }
}
