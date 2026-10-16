import { createHash } from 'node:crypto';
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
  CalendarEventBookingDto,
  CalendarFreshnessStatus,
  CreateCalendarEventPayload,
  EnsureCalendarFreshOptions,
  GoogleCalendarEvent,
  GoogleCalendarWebhookHeaders,
  MicrosoftCalendarWebhookPayload,
  MicrosoftGraphEvent,
  SyncResult,
  UpdateCalendarEventPayload,
} from './calendar.types';
import {
  CALENDAR_ACCESS_UNAVAILABLE_ERROR,
  OAUTH_CALENDAR_PROVIDERS,
  isOAuthCalendarProvider,
  type CalendarProviderAdapter,
  type CalendarSourceCleanupOptions,
  type CalendarSourceDelegate,
  type CalendarSyncCompletedListener,
  type NormalizedCalendarChange,
  type NormalizedCalendarEvent,
  type OAuthCalendarProvider,
  type UpsertCalendarEventResult,
} from './providers/calendar-provider.types';
import { GoogleCalendarAdapter } from './providers/google-calendar.adapter';
import { OutlookCalendarAdapter } from './providers/outlook-calendar.adapter';
import { resolveUserOrganizationId } from './providers/organization-resolver';
import {
  attachBookingDetails,
  loadBookingsForEvents,
  toCalendarEventBookingDto,
} from './bookings/booking-details';

export type CalendarEventWithBooking = CalendarEvent & { booking?: CalendarEventBookingDto };

type CalendarSyncStateRecord = typeof calendarSyncState.$inferSelect;
type CalendarTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type WebhookAdmission =
  | { accepted: true; state: CalendarSyncStateRecord }
  | { accepted: false; reason: 'unknown' | 'disabled' | 'token' | 'resource' | 'identity' };
type ProviderSyncResult = SyncResult & { syncToken?: string | null };
type AnyCalendarProviderAdapter = CalendarProviderAdapter<unknown>;

const DISABLED_WATCH_STATUS = 'disabled';
const BOOKING_EVENT_PROVIDERS = new Set<CalendarProvider>(['calendly', 'calcom']);
const MAX_CONSECUTIVE_CALENDAR_ACCESS_ERRORS = 5;

interface CaptureMaterial {
  fingerprint: string;
  meetingUrl: string;
  meetingPlatform: CapturePlatform;
}

interface ProviderWatchOperations {
  register: (userId: string, organizationId?: string) => Promise<CalendarFreshnessStatus>;
  stop: (
    userId: string,
    accessToken?: string | null,
    syncState?: CalendarSyncStateRecord | null,
  ) => Promise<void>;
}

@Injectable()
export class CalendarSyncService {
  private readonly logger = new Logger(CalendarSyncService.name);
  private readonly syncPromises = new Map<string, Promise<SyncResult>>();
  private readonly queuedWebhookSyncs = new Set<string>();
  private readonly adapters: Record<OAuthCalendarProvider, AnyCalendarProviderAdapter>;
  private readonly watchOperations: Record<OAuthCalendarProvider, ProviderWatchOperations>;
  private readonly sources = new Map<CalendarProvider, CalendarSourceDelegate>();
  private readonly syncCompletedListeners: CalendarSyncCompletedListener[] = [];

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly configService: ConfigService,
    private readonly wsService: WebSocketService,
    private readonly calendarAvatarService: CalendarAvatarService,
    private readonly captureOutbox: CalendarCaptureOutboxRepository,
  ) {
    this.adapters = {
      google: new GoogleCalendarAdapter(
        this.logger,
        this.calendarAvatarService,
      ) as AnyCalendarProviderAdapter,
      outlook: new OutlookCalendarAdapter(this.logger) as AnyCalendarProviderAdapter,
    };
    this.watchOperations = {
      google: {
        register: (userId, organizationId) => this.registerGoogleWatch(userId, organizationId),
        stop: (userId, accessToken, syncState) =>
          this.stopGoogleWatch(userId, accessToken, syncState),
      },
      outlook: {
        register: (userId, organizationId) => this.registerOutlookWatch(userId, organizationId),
        stop: (userId, accessToken, syncState) =>
          this.stopOutlookWatch(userId, accessToken, syncState),
      },
    };
  }

  /**
   * Registers a provider that runs its own sync engine (CalDAV, booking tools)
   * so shared entry points can dispatch to it.
   */
  registerSource(source: CalendarSourceDelegate): void {
    this.sources.set(source.provider, source);
  }

  /** Invoked after any user calendar sync settles (success or partial failure). */
  onSyncCompleted(listener: CalendarSyncCompletedListener): void {
    this.syncCompletedListeners.push(listener);
  }

  async getProviderSyncState(
    userId: string,
    provider: CalendarProvider,
  ): Promise<CalendarSyncStateRecord | null> {
    return this.getSyncState(userId, provider);
  }

  /**
   * Ensures a sync-state row bound to the organization exists so fenced
   * writes for a source provider can proceed. A disabled row stays disabled.
   */
  async ensureProviderSyncState(
    userId: string,
    provider: CalendarProvider,
    organizationId: string,
  ): Promise<CalendarSyncStateRecord> {
    const existing = await this.getSyncState(userId, provider);
    if (existing?.organizationId) return existing;
    return this.updateSyncState(userId, provider, { organizationId });
  }

  /**
   * Applies normalized changes from a source provider through the same fenced
   * upsert/tombstone path used for Google and Outlook.
   */
  async applyNormalizedChanges(
    userId: string,
    organizationId: string,
    provider: CalendarProvider,
    changes: NormalizedCalendarChange[],
  ): Promise<SyncResult> {
    const result: SyncResult = { synced: 0, created: 0, updated: 0, deleted: 0, errors: [] };
    for (const change of changes) {
      const externalEventId =
        change.kind === 'upsert' ? change.event.externalEventId : change.externalEventId;
      try {
        const outcome =
          change.kind === 'upsert'
            ? await this.persistNormalizedEvent(userId, organizationId, provider, change.event)
            : await this.cancelProviderEvent(userId, organizationId, provider, externalEventId);
        if (outcome === 'created') result.created++;
        if (outcome === 'updated') result.updated++;
        if (outcome === 'deleted') result.deleted++;
        if (outcome !== 'skipped') result.synced++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        result.errors.push(`Failed to process ${provider} event ${externalEventId}: ${message}`);
      }
    }
    return result;
  }

  /** Records a completed source-provider sync the same way OAuth syncs are recorded. */
  async finalizeSourceSync(
    userId: string,
    provider: CalendarProvider,
    organizationId: string,
    outcome: { errors: string[]; nextSyncAt: Date },
  ): Promise<CalendarFreshnessStatus> {
    const syncState = await this.getSyncState(userId, provider);
    await this.finalizeActiveSyncState(userId, provider, {
      organizationId,
      lastSyncAt: new Date(),
      nextSyncAt: outcome.nextSyncAt,
      lastError: outcome.errors.length ? outcome.errors.join('; ').slice(0, 2_000) : null,
      consecutiveErrors: outcome.errors.length
        ? String(syncState ? this.getNextConsecutiveErrorCount(syncState) : 1)
        : '0',
    });
    return this.getFreshnessStatus(userId, provider);
  }

  async recordSourceSyncFailure(
    userId: string,
    provider: CalendarProvider,
    organizationId: string | undefined,
    message: string,
  ): Promise<void> {
    await this.recordProviderSyncError(userId, provider, organizationId, message);
  }

  /** Disables a source provider's sync-state row (disconnect). No-op without one. */
  async disableSourceProvider(userId: string, provider: CalendarProvider): Promise<void> {
    const syncState = await this.getSyncState(userId, provider);
    if (!syncState?.organizationId) return;
    await this.disableProviderConnection(userId, syncState.organizationId, provider, new Date());
  }

  private async getAccessToken(
    userId: string,
    provider: CalendarProvider = 'google',
  ): Promise<string | null> {
    if (!isOAuthCalendarProvider(provider)) {
      return null;
    }
    const gatewayUrl = this.configService.get('API_GATEWAY_URL');
    const internalKey = this.configService.get('INTERNAL_SERVICE_KEY');

    if (!gatewayUrl || !internalKey) {
      this.logger.error('API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured');
      return null;
    }

    try {
      const endpoint = `${gatewayUrl}${this.adapters[provider].accessTokenPath}`;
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
    if (!isOAuthCalendarProvider(provider)) return null;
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
    return `${baseUrl.replace(/\/$/, '')}/api/calendar/webhooks/${this.adapters[provider].webhookPath}`;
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
    await this.stopProviderWatch(this.adapters.google, userId, accessToken, syncState);
  }

  private async stopOutlookWatch(
    userId: string,
    accessToken?: string | null,
    syncState?: CalendarSyncStateRecord | null,
  ): Promise<void> {
    await this.stopProviderWatch(this.adapters.outlook, userId, accessToken, syncState);
  }

  private async stopProviderWatch(
    adapter: AnyCalendarProviderAdapter,
    userId: string,
    accessToken?: string | null,
    syncState?: CalendarSyncStateRecord | null,
  ): Promise<void> {
    const state = syncState ?? (await this.getSyncState(userId, adapter.provider));
    if (!state || !adapter.hasWatchIdentity(state)) return;

    const token = accessToken ?? (await this.getAccessToken(userId, adapter.provider));
    if (!token) {
      this.logger.warn(adapter.missingStopTokenMessage(userId));
      return;
    }

    await adapter.stopWatch(token, state, userId);
  }

  async registerGoogleWatch(
    userId: string,
    organizationId?: string,
  ): Promise<CalendarFreshnessStatus> {
    return this.registerProviderWatch(this.adapters.google, userId, organizationId);
  }

  async registerOutlookWatch(
    userId: string,
    organizationId?: string,
  ): Promise<CalendarFreshnessStatus> {
    return this.registerProviderWatch(this.adapters.outlook, userId, organizationId);
  }

  private async registerProviderWatch(
    adapter: AnyCalendarProviderAdapter,
    userId: string,
    organizationId?: string,
  ): Promise<CalendarFreshnessStatus> {
    const provider = adapter.provider;
    const accessToken = await this.getAccessToken(userId, provider);
    if (!accessToken) {
      throw new Error('No valid access token');
    }

    const webhookAddress = this.resolveWebhookAddress(provider);
    if (!webhookAddress) {
      throw new Error('Calendar webhook address is not configured');
    }

    const now = new Date();
    const existing = await this.getSyncState(userId, provider);

    if (
      existing?.watchStatus === 'active' &&
      !this.isWatchExpiringSoon(existing, now) &&
      adapter.hasWatchIdentity(existing)
    ) {
      return this.buildFreshnessStatus(existing, now);
    }

    if (existing && adapter.hasWatchIdentity(existing)) {
      await this.watchOperations[provider].stop(userId, accessToken, existing);
    }

    const created = await adapter.createWatch(accessToken, { userId, webhookAddress, now });

    if (!created.ok) {
      const failure = adapter.watchRegistrationFailure(created.status, created.errorText);
      await this.updateSyncState(userId, provider, {
        organizationId: organizationId ?? existing?.organizationId ?? null,
        watchStatus: failure.watchStatus,
        watchLastError: failure.watchLastError,
      });
      throw failure.error;
    }

    const updated = await this.finalizeActiveSyncState(userId, provider, {
      organizationId: organizationId ?? existing?.organizationId ?? null,
      ...created.registration.values,
      watchStatus: 'active',
      watchLastRenewedAt: now,
      watchLastError: null,
    });
    if (!updated) {
      await created.registration.compensate();
      throw new Error(adapter.messages.watchDisabledDuringRegistration);
    }

    this.logger.log(`${adapter.messages.watchRegistered} for user ${userId}`);
    return this.buildFreshnessStatus(updated, now);
  }

  async activateCalendarConnection(
    userId: string,
    organizationId?: string,
    provider: CalendarProvider = 'google',
  ): Promise<CalendarFreshnessStatus> {
    const source = this.sources.get(provider);
    if (!organizationId && source) {
      organizationId =
        (await resolveUserOrganizationId(this.drizzle.db, userId, null)) ?? undefined;
    }
    if (!organizationId) throw new Error('Calendar activation requires organization identity');
    await this.updateSyncState(userId, provider, {
      organizationId,
      watchStatus: null,
      watchLastError: null,
    });
    if (source) {
      await source.activate(userId, organizationId);
      return this.getFreshnessStatus(userId, provider);
    }
    await this.syncUserCalendar(userId, organizationId, provider);
    return this.watchOperations[isOAuthCalendarProvider(provider) ? provider : 'google'].register(
      userId,
      organizationId,
    );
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
        this.notifySyncCompleted(userId, organizationId, provider);
      },
    );
    this.syncPromises.set(key, promise);
    return promise;
  }

  private notifySyncCompleted(
    userId: string,
    organizationId: string | undefined,
    provider: CalendarProvider | undefined,
  ): void {
    for (const listener of this.syncCompletedListeners) {
      void Promise.resolve()
        .then(() => listener({ userId, organizationId, provider }))
        .catch((error: unknown) => {
          this.logger.warn(
            `Calendar sync completion listener failed for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
  }

  private async syncUserCalendarForProviders(
    userId: string,
    organizationId?: string,
    provider?: CalendarProvider,
  ): Promise<SyncResult> {
    if (provider) {
      const source = this.sources.get(provider);
      if (source) {
        return source.sync(userId, organizationId, { reason: 'manual' });
      }
      return this.syncUserCalendarInternal(userId, organizationId, provider);
    }

    const tokens = await Promise.all(
      OAUTH_CALENDAR_PROVIDERS.map((candidate) => this.getAccessToken(userId, candidate)),
    );
    const providers: CalendarProvider[] = OAUTH_CALENDAR_PROVIDERS.filter((_candidate, index) =>
      Boolean(tokens[index]),
    );
    const userSyncSources = await this.getConnectedSources(userId, (source) =>
      Boolean(source.includeInUserSync),
    );

    if (providers.length === 0 && userSyncSources.length === 0) {
      // Booking-only users have fallback events, so they are not "not connected".
      const bookingSources = await this.getConnectedSources(
        userId,
        (source) => source.kind === 'booking',
      );
      if (bookingSources.length > 0) {
        return { synced: 0, created: 0, updated: 0, deleted: 0, errors: [] };
      }
      return {
        synced: 0,
        created: 0,
        updated: 0,
        deleted: 0,
        errors: ['No valid access token'],
      };
    }

    const results = await Promise.all([
      ...providers.map((connectedProvider) =>
        this.syncUserCalendarInternal(userId, organizationId, connectedProvider),
      ),
      ...userSyncSources.map((source) => source.sync(userId, organizationId, { reason: 'manual' })),
    ]);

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

  private async getConnectedSources(
    userId: string,
    predicate: (source: CalendarSourceDelegate) => boolean,
  ): Promise<CalendarSourceDelegate[]> {
    const candidates = Array.from(this.sources.values()).filter(predicate);
    const connected = await Promise.all(
      candidates.map(async (source) => {
        try {
          return await source.isConnected(userId);
        } catch (error) {
          this.logger.warn(
            `Unable to resolve ${source.provider} connection for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return false;
        }
      }),
    );
    return candidates.filter((_source, index) => connected[index]);
  }

  /**
   * Whether the user has any connected calendar (Google, Outlook, or a
   * registered calendar source such as CalDAV). Booking tools do not count.
   */
  async hasConnectedCalendar(userId: string): Promise<boolean> {
    const tokens = await Promise.all(
      OAUTH_CALENDAR_PROVIDERS.map((candidate) => this.getAccessToken(userId, candidate)),
    );
    if (tokens.some(Boolean)) return true;
    const calendarSources = await this.getConnectedSources(
      userId,
      (source) => source.kind === 'calendar',
    );
    return calendarSources.length > 0;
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

    if (!isOAuthCalendarProvider(provider)) {
      result.errors.push(`Unsupported calendar provider: ${provider}`);
      result.freshness = await this.getFreshnessStatus(userId, provider);
      return result;
    }
    const adapter = this.adapters[provider];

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
      const syncResult = await this.syncProviderEvents(
        adapter,
        userId,
        organizationId,
        accessToken,
        existingSyncToken,
      );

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
          await this.watchOperations[provider].register(userId, organizationId);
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

      await this.recordProviderSyncError(userId, provider, organizationId, message);

      result.freshness = await this.getFreshnessStatus(userId, provider);
    }

    return result;
  }

  private async recordProviderSyncError(
    userId: string,
    provider: CalendarProvider,
    organizationId: string | undefined,
    message: string,
  ): Promise<void> {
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
        .where(and(eq(calendarSyncState.userId, userId), eq(calendarSyncState.provider, provider)));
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
  }

  private async syncProviderEvents(
    adapter: AnyCalendarProviderAdapter,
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
    const events = await adapter.fetchEvents(accessToken, syncToken);

    for (const event of events.items) {
      try {
        const upserted = await this.applyProviderEvent(
          adapter,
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
        result.errors.push(
          `Failed to process ${adapter.label} event ${adapter.eventId(event)}: ${message}`,
        );
      }
    }

    result.syncToken = events.syncToken;
    return result;
  }

  private async fetchOutlookCalendarEvents(
    accessToken: string,
    deltaLink?: string,
  ): Promise<{ items: MicrosoftGraphEvent[]; deltaLink?: string | null }> {
    return (this.adapters.outlook as unknown as OutlookCalendarAdapter).fetchCalendarEvents(
      accessToken,
      deltaLink,
    );
  }

  private async upsertGoogleCalendarEvent(
    userId: string,
    organizationId: string | undefined,
    event: GoogleCalendarEvent,
    accessToken: string,
  ): Promise<UpsertCalendarEventResult> {
    return this.applyProviderEvent(
      this.adapters.google,
      userId,
      organizationId,
      event,
      accessToken,
    );
  }

  private async upsertOutlookCalendarEvent(
    userId: string,
    organizationId: string | undefined,
    event: MicrosoftGraphEvent,
  ): Promise<UpsertCalendarEventResult> {
    return this.applyProviderEvent(this.adapters.outlook, userId, organizationId, event, '');
  }

  private async applyProviderEvent(
    adapter: AnyCalendarProviderAdapter,
    userId: string,
    organizationId: string | undefined,
    event: unknown,
    accessToken: string,
  ): Promise<UpsertCalendarEventResult> {
    if (adapter.isCancelled(event)) {
      if (!organizationId) {
        throw new Error(`${adapter.label} calendar cancellation requires organization identity`);
      }
      return this.cancelProviderEvent(
        userId,
        organizationId,
        adapter.provider,
        adapter.eventId(event),
      );
    }
    if (!organizationId) return 'skipped';

    const normalized = await adapter.normalize(event, { userId, accessToken });
    if (!normalized) return 'skipped';

    return this.persistNormalizedEvent(userId, organizationId, adapter.provider, normalized);
  }

  private async cancelProviderEvent(
    userId: string,
    organizationId: string,
    provider: CalendarProvider,
    externalEventId: string,
  ): Promise<UpsertCalendarEventResult> {
    const result = await this.withActiveProviderConnection(userId, organizationId, provider, () =>
      this.captureOutbox.cancelProviderEvent({
        userId,
        organizationId,
        provider,
        externalEventId,
        reason: 'PROVIDER_CANCELLED',
      }),
    );
    return result ? 'deleted' : 'skipped';
  }

  /**
   * Upserts one normalized provider event inside the provider-connection fence
   * and reserves capture planning when its material fingerprint changes.
   */
  private async persistNormalizedEvent(
    userId: string,
    organizationId: string,
    provider: CalendarProvider,
    event: NormalizedCalendarEvent,
  ): Promise<UpsertCalendarEventResult> {
    const captureMaterial = this.captureMaterial({
      meetingUrl: event.meetingUrl,
      startTime: event.startTime,
      endTime: event.endTime,
      organizerIsSelf: event.organizerIsSelf,
      selfResponseStatus: event.selfResponseStatus,
      eventStatus: event.eventStatus,
    });

    const baseEventData = {
      provider,
      externalEventId: event.externalEventId,
      externalCalendarId: event.externalCalendarId,
      title: event.title,
      description: event.description,
      startTime: event.startTime,
      endTime: event.endTime,
      meetingUrl: event.meetingUrl,
      meetingPlatform: captureMaterial?.meetingPlatform ?? null,
      sourceUrl: event.sourceUrl,
      organizerEmail: event.organizerEmail,
      organizerDisplayName: event.organizerDisplayName,
      organizerIsSelf: event.organizerIsSelf,
      selfAttendeeEmail: event.selfAttendeeEmail,
      selfResponseStatus: event.selfResponseStatus,
      attendees: event.attendees,
      location: event.location,
      lastSyncedAt: new Date(),
      organizationId,
      eventStatus: event.eventStatus,
      isDismissed: false,
      ...(event.recurrence
        ? {
            recurringEventId: event.recurrence.recurringEventId,
            originalStartTime: event.recurrence.originalStartTime,
            recurrenceRule: event.recurrence.recurrenceRule,
          }
        : {}),
    };

    const eventDataWithProfiles = {
      ...baseEventData,
      attendeeProfiles: event.attendeeProfiles,
    };

    return (
      (await this.withActiveProviderConnection(userId, organizationId, provider, async (tx) => {
        const [existing] = await tx
          .select()
          .from(calendarEvents)
          .where(
            and(
              eq(calendarEvents.userId, userId),
              eq(calendarEvents.organizationId, organizationId),
              eq(calendarEvents.provider, provider),
              eq(calendarEvents.externalEventId, event.externalEventId),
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

  private parseMicrosoftGraphDateTime(
    value: MicrosoftGraphEvent['start'] | MicrosoftGraphEvent['end'],
  ): Date | null {
    return (this.adapters.outlook as unknown as OutlookCalendarAdapter).parseGraphDateTime(value);
  }

  async getUpcomingEvents(
    userId: string,
    minutesAhead: number = 60,
  ): Promise<CalendarEventWithBooking[]> {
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

    return this.dedupeCalendarEvents(await attachBookingDetails(this.drizzle.db, userId, events));
  }

  async forceFullSync(userId: string, provider?: CalendarProvider): Promise<void> {
    const source = provider ? this.sources.get(provider) : undefined;
    if (source) {
      await source.forceFullSync?.(userId);
    } else if (provider) {
      await this.updateSyncState(userId, provider, { syncToken: null });
    } else {
      await Promise.all(
        OAUTH_CALENDAR_PROVIDERS.map((candidate) =>
          this.updateSyncState(userId, candidate, { syncToken: null }),
        ),
      );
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

  async getEventsForDate(userId: string, date?: Date): Promise<CalendarEventWithBooking[]> {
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

    return this.dedupeCalendarEvents(await attachBookingDetails(this.drizzle.db, userId, events));
  }

  private dedupeCalendarEvents<T extends CalendarEvent>(events: T[]): T[] {
    const seen = new Set<string>();
    const kept = new Set<T>();

    // Calendar events claim their dedupe slot before booking fallback events,
    // so a fallback never hides (or duplicates) the real meeting.
    const byPriority = [
      ...events.filter((event) => !BOOKING_EVENT_PROVIDERS.has(event.provider)),
      ...events.filter((event) => BOOKING_EVENT_PROVIDERS.has(event.provider)),
    ];
    for (const event of byPriority) {
      const meetingKey = event.meetingUrl?.trim().toLowerCase();
      const attendees = new Set((event.attendees ?? []).map((attendee) => attendee.toLowerCase()));
      const attendeeKey = Array.from(attendees).sort().slice(0, 5).join(',');
      const timeBucket = Math.round(event.startTime.getTime() / (2 * 60 * 1000));
      const fuzzyKey = [event.title.trim().toLowerCase(), timeBucket, attendeeKey].join(':');
      const key = meetingKey ? `url:${meetingKey}` : `fuzzy:${fuzzyKey}`;

      if (seen.has(key)) continue;
      seen.add(key);
      kept.add(event);
    }

    return events.filter((event) => kept.has(event));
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

  async getEventById(userId: string, eventId: string): Promise<CalendarEventWithBooking | null> {
    const [event] = await this.drizzle.db
      .select()
      .from(calendarEvents)
      .where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)))
      .limit(1);

    if (!event) return null;
    const bookings = await loadBookingsForEvents(this.drizzle.db, userId, [event]);
    const booking = bookings.get(event.id);
    return booking ? { ...event, booking: toCalendarEventBookingDto(booking) } : event;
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

  async cleanupUserCalendarData(
    userId: string,
    provider?: CalendarProvider,
    options: CalendarSourceCleanupOptions = {},
  ): Promise<void> {
    const source = provider ? this.sources.get(provider) : undefined;
    if (source) {
      await source.cleanup(userId, options);
      this.logger.log(`Cleaned up ${source.provider} calendar data for user ${userId}`);
      this.notifySyncCompleted(userId, undefined, source.provider);
      return;
    }

    const providers: CalendarProvider[] = provider ? [provider] : [...OAUTH_CALENDAR_PROVIDERS];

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
      if (isOAuthCalendarProvider(calendarProvider)) {
        await this.watchOperations[calendarProvider].stop(userId, undefined, syncState);
      }

      await this.captureOutbox.cancelProviderEvents({
        userId,
        organizationId: syncState.organizationId,
        provider: calendarProvider,
        reason: 'INTEGRATION_DISCONNECTED',
      });
    }

    this.logger.log(`Cleaned up ${provider ?? 'all'} calendar data for user ${userId}`);
    this.notifySyncCompleted(userId, undefined, provider);
  }
}
