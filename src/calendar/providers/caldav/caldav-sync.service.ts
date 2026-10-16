import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, eq, gte, inArray, lte, notInArray, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  caldavAccounts,
  caldavCalendars,
  calendarEvents,
  calendarSyncState,
  type CaldavAccount,
  type CaldavCalendar,
} from '../../../database';
import { CalendarCaptureOutboxRepository } from '../../../capture/persistence/calendar-capture-outbox.repository';
import { CalendarSyncService } from '../../calendar-sync.service';
import type { SyncResult } from '../../calendar.types';
import type {
  CalendarSourceCleanupOptions,
  CalendarSourceDelegate,
  CalendarSourceSyncOptions,
  NormalizedCalendarChange,
} from '../calendar-provider.types';
import { resolveUserOrganizationId } from '../organization-resolver';
import {
  CaldavAuthError,
  CaldavClient,
  CaldavSyncTokenInvalidError,
  type CaldavObject,
} from './caldav-client';
import {
  CaldavCredentialsClient,
  type CaldavAccountCredentials,
} from './caldav-credentials.client';
import { caldavSeriesId, mapCaldavIcsToChanges } from './caldav-ics.mapper';

export const CALDAV_POLL_INTERVAL_MS = 5 * 60 * 1000;
const WINDOW_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_LOOKAHEAD_MS = 60 * 24 * 60 * 60 * 1000;
/** A full window reconcile runs at least this often so recurrences roll forward. */
const FULL_RECONCILE_BUCKET_MS = 6 * 60 * 60 * 1000;
/** Non-forced syncs (manual sync, read-path freshness) are skipped this soon after the last one. */
const MIN_SYNC_INTERVAL_MS = 60 * 1000;
const POLL_TIME_BUDGET_MS = 4 * 60 * 1000;
const DISABLED_WATCH_STATUS = 'disabled';

interface SyncWindow {
  start: Date;
  end: Date;
}

interface CalendarSyncContext {
  userId: string;
  organizationId: string;
  calendar: CaldavCalendar;
  selfEmails: string[];
  window: SyncWindow;
  now: Date;
  force: boolean;
}

function emptyResult(): SyncResult {
  return { synced: 0, created: 0, updated: 0, deleted: 0, errors: [] };
}

function mergeResult(target: SyncResult, source: SyncResult): void {
  target.synced += source.synced;
  target.created += source.created;
  target.updated += source.updated;
  target.deleted += source.deleted;
  target.errors.push(...source.errors);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const notCancelled = sql`coalesce(lower(trim(${calendarEvents.eventStatus})), '') not in ('cancelled', 'canceled', 'deleted')`;

/**
 * Polls CalDAV accounts (iCloud, Fastmail, Nextcloud, ...) and writes their
 * events into calendar_events through CalendarSyncService's fenced persistence.
 */
@Injectable()
export class CaldavSyncService implements CalendarSourceDelegate, OnModuleInit {
  readonly provider = 'caldav' as const;
  readonly kind = 'calendar' as const;
  readonly includeInUserSync = true;

  private readonly logger = new Logger(CaldavSyncService.name);
  private readonly inFlight = new Map<string, Promise<SyncResult>>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly calendarSync: CalendarSyncService,
    private readonly credentials: CaldavCredentialsClient,
    private readonly captureOutbox: CalendarCaptureOutboxRepository,
  ) {}

  onModuleInit(): void {
    this.calendarSync.registerSource(this);
  }

  async isConnected(userId: string): Promise<boolean> {
    const [account] = await this.drizzle.db
      .select({ id: caldavAccounts.id })
      .from(caldavAccounts)
      .where(and(eq(caldavAccounts.userId, userId), eq(caldavAccounts.status, 'active')))
      .limit(1);
    return Boolean(account);
  }

  async activate(userId: string, organizationId: string | undefined): Promise<void> {
    void this.sync(userId, organizationId, { reason: 'connect', force: true }).catch((error) => {
      this.logger.warn(`CalDAV backfill failed for user ${userId}: ${errorMessage(error)}`);
    });
  }

  async forceFullSync(userId: string): Promise<void> {
    await this.drizzle.db
      .update(caldavCalendars)
      .set({ syncToken: null, ctag: null })
      .where(eq(caldavCalendars.userId, userId));
  }

  sync(
    userId: string,
    organizationId: string | undefined,
    options: CalendarSourceSyncOptions,
  ): Promise<SyncResult> {
    const existing = this.inFlight.get(userId);
    if (existing) return existing;

    const promise = this.syncUser(userId, organizationId, options).finally(() =>
      this.inFlight.delete(userId),
    );
    this.inFlight.set(userId, promise);
    return promise;
  }

  /** Scheduler entry point: syncs every user whose CalDAV poll is due. */
  async syncDueUsers(now = new Date()): Promise<{ users: number; errors: number }> {
    const accountUsers = await this.drizzle.db
      .selectDistinct({ userId: caldavAccounts.userId })
      .from(caldavAccounts)
      .where(eq(caldavAccounts.status, 'active'));
    if (accountUsers.length === 0) return { users: 0, errors: 0 };

    const states = await this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        organizationId: calendarSyncState.organizationId,
        nextSyncAt: calendarSyncState.nextSyncAt,
        watchStatus: calendarSyncState.watchStatus,
      })
      .from(calendarSyncState)
      .where(
        and(
          eq(calendarSyncState.provider, this.provider),
          inArray(
            calendarSyncState.userId,
            accountUsers.map((row) => row.userId),
          ),
        ),
      );
    const stateByUser = new Map(states.map((state) => [state.userId, state]));
    const dueBefore = now.getTime() + 30_000;
    const due = accountUsers
      .map((row) => ({ userId: row.userId, state: stateByUser.get(row.userId) }))
      .filter(
        ({ state }) =>
          !state ||
          (state.watchStatus !== DISABLED_WATCH_STATUS &&
            (!state.nextSyncAt || state.nextSyncAt.getTime() <= dueBefore)),
      );

    const startedAt = Date.now();
    let errors = 0;
    let processed = 0;
    for (const { userId, state } of due) {
      if (Date.now() - startedAt > POLL_TIME_BUDGET_MS) {
        this.logger.warn(
          `CalDAV poll time budget exceeded; ${due.length - processed} user(s) deferred to the next tick`,
        );
        break;
      }
      processed++;
      try {
        const result = await this.calendarSync.syncUserCalendar(
          userId,
          state?.organizationId ?? undefined,
          this.provider,
        );
        if (result.errors.length) errors++;
      } catch (error) {
        errors++;
        this.logger.warn(`CalDAV poll failed for user ${userId}: ${errorMessage(error)}`);
      }
    }
    return { users: processed, errors };
  }

  private async syncUser(
    userId: string,
    requestedOrganizationId: string | undefined,
    options: CalendarSourceSyncOptions,
  ): Promise<SyncResult> {
    const result = emptyResult();
    const syncState = await this.calendarSync.getProviderSyncState(userId, this.provider);
    if (
      syncState?.watchStatus === DISABLED_WATCH_STATUS ||
      (!options.force &&
        syncState?.lastSyncAt &&
        Date.now() - syncState.lastSyncAt.getTime() < MIN_SYNC_INTERVAL_MS)
    ) {
      result.freshness = await this.calendarSync.getFreshnessStatus(userId, this.provider);
      return result;
    }

    const accounts = await this.drizzle.db
      .select()
      .from(caldavAccounts)
      .where(eq(caldavAccounts.userId, userId));
    const calendars = await this.drizzle.db
      .select()
      .from(caldavCalendars)
      .where(eq(caldavCalendars.userId, userId));

    const organizationId = await resolveUserOrganizationId(
      this.drizzle.db,
      userId,
      requestedOrganizationId ??
        syncState?.organizationId ??
        accounts.find((account) => account.organizationId)?.organizationId ??
        null,
    );
    if (!organizationId) {
      this.logger.warn(`Skipping CalDAV sync for user ${userId}: no organization`);
      result.errors.push('CalDAV sync requires organization identity');
      return result;
    }
    await this.calendarSync.ensureProviderSyncState(userId, this.provider, organizationId);

    const now = new Date();
    const window = {
      start: new Date(now.getTime() - WINDOW_LOOKBACK_MS),
      end: new Date(now.getTime() + WINDOW_LOOKAHEAD_MS),
    };

    const activeAccounts = accounts.filter((account) => account.status === 'active');
    let credentials: CaldavAccountCredentials[] = [];
    if (activeAccounts.length > 0) {
      try {
        credentials = await this.credentials.getAccounts(userId);
      } catch (error) {
        const message = `CalDAV credentials unavailable: ${errorMessage(error)}`;
        this.logger.warn(`${message} (user ${userId})`);
        await this.calendarSync.recordSourceSyncFailure(
          userId,
          this.provider,
          organizationId,
          message,
        );
        result.errors.push(message);
        result.freshness = await this.calendarSync.getFreshnessStatus(userId, this.provider);
        return result;
      }
    }

    for (const account of activeAccounts) {
      const credential = credentials.find((candidate) => candidate.id === account.id);
      if (!credential) {
        result.errors.push(`CalDAV account ${account.id} has no credentials`);
        continue;
      }
      mergeResult(
        result,
        await this.syncAccount(
          userId,
          organizationId,
          account,
          credential,
          calendars.filter((calendar) => calendar.accountId === account.id && calendar.syncEnabled),
          window,
          now,
          Boolean(options.force),
        ),
      );
    }

    mergeResult(
      result,
      await this.removeOrphanedEvents(
        userId,
        organizationId,
        calendars.filter((calendar) => calendar.syncEnabled).map((calendar) => calendar.id),
      ),
    );

    result.freshness = await this.calendarSync.finalizeSourceSync(
      userId,
      this.provider,
      organizationId,
      {
        errors: result.errors,
        nextSyncAt: new Date(now.getTime() + CALDAV_POLL_INTERVAL_MS),
      },
    );
    this.logger.log(
      `Synced ${result.synced} caldav events for user ${userId} (created: ${result.created}, updated: ${result.updated}, deleted: ${result.deleted}, errors: ${result.errors.length})`,
    );
    return result;
  }

  private async syncAccount(
    userId: string,
    organizationId: string,
    account: CaldavAccount,
    credential: CaldavAccountCredentials,
    calendars: CaldavCalendar[],
    window: SyncWindow,
    now: Date,
    force: boolean,
  ): Promise<SyncResult> {
    const result = emptyResult();
    const client = new CaldavClient({
      username: credential.username,
      password: credential.password,
    });
    const selfEmails = [account.username, account.email, credential.username]
      .filter((value): value is string => Boolean(value?.trim()))
      .map((value) => value.trim().toLowerCase());
    const calendarErrors: string[] = [];

    try {
      for (const calendar of calendars) {
        try {
          mergeResult(
            result,
            await this.syncCalendar(client, {
              userId,
              organizationId,
              calendar,
              selfEmails,
              window,
              now,
              force,
            }),
          );
        } catch (error) {
          if (error instanceof CaldavAuthError) throw error;
          const message = `CalDAV calendar ${calendar.id} sync failed: ${errorMessage(error)}`;
          calendarErrors.push(message);
          await this.drizzle.db
            .update(caldavCalendars)
            .set({ lastError: message.slice(0, 1_000) })
            .where(eq(caldavCalendars.id, calendar.id));
        }
      }
      result.errors.push(...calendarErrors);
      await this.drizzle.db
        .update(caldavAccounts)
        .set({
          lastSyncAt: now,
          lastError: calendarErrors.length ? calendarErrors.join('; ').slice(0, 1_000) : null,
        })
        .where(and(eq(caldavAccounts.id, account.id), eq(caldavAccounts.status, 'active')));
    } catch (error) {
      if (!(error instanceof CaldavAuthError)) throw error;
      const message = `CalDAV server rejected the account credentials (${error.status})`;
      this.logger.warn(`${message} for account ${account.id}; marking needs_reauth`);
      await this.drizzle.db
        .update(caldavAccounts)
        .set({ status: 'needs_reauth', lastError: message })
        .where(eq(caldavAccounts.id, account.id));
      result.errors.push(message);
    }
    return result;
  }

  private async syncCalendar(
    client: CaldavClient,
    context: CalendarSyncContext,
  ): Promise<SyncResult> {
    const { calendar, now } = context;
    const fullDue =
      context.force ||
      !calendar.lastSyncAt ||
      Math.floor(now.getTime() / FULL_RECONCILE_BUCKET_MS) !==
        Math.floor(calendar.lastSyncAt.getTime() / FULL_RECONCILE_BUCKET_MS);

    let tokenInvalid = false;
    if (calendar.syncToken && !fullDue) {
      try {
        const changes = await client.syncChanges(calendar.url, calendar.syncToken);
        if (changes.deletedUrls.length === 0) {
          const result =
            changes.changedUrls.length > 0
              ? await this.applyObjects(
                  context,
                  await client.fetchObjects(calendar.url, { objectUrls: changes.changedUrls }),
                  'series',
                )
              : emptyResult();
          await this.persistCalendarState(calendar.id, {
            syncToken: changes.syncToken ?? calendar.syncToken,
            lastSyncAt: now,
          });
          return result;
        }
        // Deletions only carry hrefs; reconcile the whole window to find their events.
      } catch (error) {
        if (!(error instanceof CaldavSyncTokenInvalidError)) throw error;
        tokenInvalid = true;
      }
    }

    const state = await client.getCollectionState(calendar.url);
    if (!fullDue && !tokenInvalid && state.ctag && calendar.ctag === state.ctag) {
      await this.persistCalendarState(calendar.id, {
        syncToken: state.syncToken ?? calendar.syncToken,
        lastSyncAt: now,
      });
      return emptyResult();
    }

    const objects = await client.fetchObjects(calendar.url, { timeRange: context.window });
    const result = await this.applyObjects(context, objects, 'window');
    await this.persistCalendarState(calendar.id, {
      syncToken: state.syncToken,
      ctag: state.ctag,
      lastSyncAt: now,
    });
    return result;
  }

  private async persistCalendarState(
    calendarId: string,
    values: { syncToken: string | null; ctag?: string | null; lastSyncAt: Date },
  ): Promise<void> {
    await this.drizzle.db
      .update(caldavCalendars)
      .set({ ...values, lastError: null })
      .where(eq(caldavCalendars.id, calendarId));
  }

  /**
   * Maps and applies calendar objects, then tombstones events of this
   * calendar that the objects no longer produce. 'window' reconciles every
   * event of the calendar in the sync window; 'series' only the UIDs fetched.
   */
  /**
   * Reflects a write Collabute just made (create/update: the new object;
   * delete: null) into calendar_events right away instead of waiting for the
   * next poll. Uses the same mapper and series reconciliation as sync.
   */
  async applyWrittenObject(input: {
    userId: string;
    organizationId: string;
    calendar: CaldavCalendar;
    account: Pick<CaldavAccount, 'username' | 'email'>;
    uid: string;
    ics: string | null;
  }): Promise<SyncResult> {
    await this.calendarSync.ensureProviderSyncState(
      input.userId,
      this.provider,
      input.organizationId,
    );
    const now = new Date();
    const context: CalendarSyncContext = {
      userId: input.userId,
      organizationId: input.organizationId,
      calendar: input.calendar,
      selfEmails: [input.account.username, input.account.email]
        .filter((value): value is string => Boolean(value?.trim()))
        .map((value) => value.trim().toLowerCase()),
      window: {
        start: new Date(now.getTime() - WINDOW_LOOKBACK_MS),
        end: new Date(now.getTime() + WINDOW_LOOKAHEAD_MS),
      },
      now,
      force: false,
    };
    return this.applyObjects(
      context,
      input.ics ? [{ url: '', etag: null, data: input.ics }] : [],
      'series',
      [input.uid],
    );
  }

  private async applyObjects(
    context: CalendarSyncContext,
    objects: CaldavObject[],
    scope: 'window' | 'series',
    extraUids: string[] = [],
  ): Promise<SyncResult> {
    const result = emptyResult();
    const changes: NormalizedCalendarChange[] = [];
    const uids = new Set<string>(extraUids);
    let mappingFailed = false;

    for (const object of objects) {
      try {
        const mapped = mapCaldavIcsToChanges({
          calendarId: context.calendar.id,
          ics: object.data,
          selfEmails: context.selfEmails,
          window: context.window,
          calendarTimezone: context.calendar.timezone,
        });
        mapped.uids.forEach((uid) => uids.add(uid));
        changes.push(...mapped.changes);
      } catch (error) {
        mappingFailed = true;
        result.errors.push(
          `CalDAV object in calendar ${context.calendar.id} could not be parsed: ${errorMessage(error)}`,
        );
      }
    }

    mergeResult(
      result,
      await this.calendarSync.applyNormalizedChanges(
        context.userId,
        context.organizationId,
        this.provider,
        changes,
      ),
    );

    // A parse failure could hide live events; skip stale removal this round.
    if (mappingFailed && scope === 'window') return result;

    const produced = new Set(
      changes.map((change) =>
        change.kind === 'upsert' ? change.event.externalEventId : change.externalEventId,
      ),
    );
    const seriesIds = Array.from(uids).map((uid) => caldavSeriesId(context.calendar.id, uid));
    if (scope === 'series' && seriesIds.length === 0) return result;

    const existing = await this.drizzle.db
      .select({ externalEventId: calendarEvents.externalEventId })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, context.userId),
          eq(calendarEvents.organizationId, context.organizationId),
          eq(calendarEvents.provider, this.provider),
          eq(calendarEvents.externalCalendarId, context.calendar.id),
          gte(calendarEvents.endTime, context.window.start),
          lte(calendarEvents.startTime, context.window.end),
          notCancelled,
          ...(scope === 'series'
            ? [
                or(
                  inArray(calendarEvents.externalEventId, seriesIds),
                  inArray(calendarEvents.recurringEventId, seriesIds),
                ),
              ]
            : []),
        ),
      );
    const stale = existing
      .map((row) => row.externalEventId)
      .filter((externalEventId) => !produced.has(externalEventId));
    if (stale.length > 0) {
      mergeResult(
        result,
        await this.calendarSync.applyNormalizedChanges(
          context.userId,
          context.organizationId,
          this.provider,
          stale.map((externalEventId) => ({ kind: 'cancel' as const, externalEventId })),
        ),
      );
    }
    return result;
  }

  /** Tombstones caldav events whose calendar was disabled or deleted. */
  private async removeOrphanedEvents(
    userId: string,
    organizationId: string,
    liveCalendarIds: string[],
  ): Promise<SyncResult> {
    const orphans = await this.drizzle.db
      .select({ externalEventId: calendarEvents.externalEventId })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          eq(calendarEvents.organizationId, organizationId),
          eq(calendarEvents.provider, this.provider),
          notCancelled,
          ...(liveCalendarIds.length
            ? [notInArray(calendarEvents.externalCalendarId, liveCalendarIds)]
            : []),
        ),
      );
    if (orphans.length === 0) return emptyResult();
    return this.calendarSync.applyNormalizedChanges(
      userId,
      organizationId,
      this.provider,
      orphans.map((row) => ({ kind: 'cancel' as const, externalEventId: row.externalEventId })),
    );
  }

  /**
   * Disconnect cleanup. The gateway may delete the account (cascading its
   * calendars) before calling, so events are removed by orphan detection: any
   * caldav event whose calendar no longer exists or is disabled, plus the
   * named account's calendars when it still exists.
   */
  async cleanup(userId: string, options: CalendarSourceCleanupOptions): Promise<void> {
    const remainingAccounts = await this.drizzle.db
      .select({ id: caldavAccounts.id })
      .from(caldavAccounts)
      .where(
        and(
          eq(caldavAccounts.userId, userId),
          ...(options.accountId ? [sql`${caldavAccounts.id} <> ${options.accountId}`] : []),
        ),
      );
    const liveCalendarIds = (
      await this.drizzle.db
        .select({
          id: caldavCalendars.id,
          accountId: caldavCalendars.accountId,
          syncEnabled: caldavCalendars.syncEnabled,
        })
        .from(caldavCalendars)
        .where(eq(caldavCalendars.userId, userId))
    )
      .filter((calendar) => calendar.syncEnabled && calendar.accountId !== options.accountId)
      .map((calendar) => calendar.id);

    if (remainingAccounts.length === 0) {
      await this.calendarSync.disableSourceProvider(userId, this.provider);
    }

    const orphans = await this.drizzle.db
      .select({
        externalEventId: calendarEvents.externalEventId,
        organizationId: calendarEvents.organizationId,
      })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, userId),
          eq(calendarEvents.provider, this.provider),
          notCancelled,
          ...(liveCalendarIds.length && remainingAccounts.length
            ? [notInArray(calendarEvents.externalCalendarId, liveCalendarIds)]
            : []),
        ),
      );

    const byOrganization = new Map<string, string[]>();
    for (const row of orphans) {
      const ids = byOrganization.get(row.organizationId) ?? [];
      ids.push(row.externalEventId);
      byOrganization.set(row.organizationId, ids);
    }
    for (const [organizationId, externalEventIds] of byOrganization) {
      await this.captureOutbox.cancelProviderEventsByExternalIds({
        userId,
        organizationId,
        provider: this.provider,
        reason: 'INTEGRATION_DISCONNECTED',
        externalEventIds,
      });
    }
  }
}
