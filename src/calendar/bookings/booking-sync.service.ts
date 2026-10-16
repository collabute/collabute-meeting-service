import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, asc, eq, gte, inArray, lte, notInArray, sql } from 'drizzle-orm';
import {
  DrizzleService,
  bookingProviderConnections,
  calendarBookings,
  calendarEvents,
  calendarSyncState,
  type BookingProvider,
  type BookingProviderConnection,
  type CalendarBooking,
} from '../../database';
import { CalendarCaptureOutboxRepository } from '../../capture/persistence/calendar-capture-outbox.repository';
import { CalendarSyncService } from '../calendar-sync.service';
import type { SyncResult } from '../calendar.types';
import type {
  CalendarSourceDelegate,
  CalendarSourceSyncOptions,
  NormalizedCalendarEvent,
} from '../providers/calendar-provider.types';
import { resolveUserOrganizationId } from '../providers/organization-resolver';
import {
  BookingApiError,
  BookingTokenClient,
  CalcomApiClient,
  CalendlyApiClient,
} from './booking-api.clients';
import {
  matchBookingToCalendarEvent,
  planBookingReconciliation,
  type BookingMatchCandidate,
} from './booking-matcher';
import {
  BookingTokenUnavailableError,
  type BookingWebhookRequest,
  type NormalizedBooking,
} from './booking.types';
import {
  isCalcomBookingOwnedBy,
  normalizeCalcomApiBooking,
  normalizeCalcomWebhookBooking,
  parseCalcomWebhook,
  type CalcomBookingReference,
  type ParsedCalcomWebhook,
} from './calcom.normalizer';
import {
  isCalendlyEventOwnedBy,
  normalizeCalendlyBooking,
  parseCalendlyWebhook,
  type CalendlyInvitee,
  type CalendlyScheduledEvent,
  type ParsedCalendlyWebhook,
} from './calendly.normalizer';

export const BOOKING_PROVIDERS: readonly BookingProvider[] = ['calendly', 'calcom'];
const WINDOW_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_LOOKAHEAD_MS = 60 * 24 * 60 * 60 * 1000;
const POLL_INTERVAL_WITHOUT_WEBHOOK_MS = 15 * 60 * 1000;
const POLL_INTERVAL_WITH_WEBHOOK_MS = 24 * 60 * 60 * 1000;
const MATCH_CANDIDATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const REMATCH_LIMIT = 200;
const POLL_TIME_BUDGET_MS = 12 * 60 * 1000;
const DISABLED_WATCH_STATUS = 'disabled';
const FALLBACK_EXTERNAL_CALENDAR_ID = 'primary';

export function isBookingProvider(value: unknown): value is BookingProvider {
  return value === 'calendly' || value === 'calcom';
}

function emptyResult(): SyncResult {
  return { synced: 0, created: 0, updated: 0, deleted: 0, errors: [] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

/** Lazily memoized "does this user have a connected calendar?" for one batch. */
type ConnectedCalendarProbe = () => Promise<boolean>;

/**
 * Ingests Calendly and Cal.com bookings, links each to the matching synced
 * calendar event, and creates a fallback calendar event only when the user has
 * no calendar connected, so every booked meeting appears (and is captured) once.
 */
@Injectable()
export class BookingSyncService implements OnModuleInit {
  private readonly logger = new Logger(BookingSyncService.name);
  private readonly userQueues = new Map<string, Promise<unknown>>();
  private readonly inFlightSyncs = new Map<string, Promise<SyncResult>>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly calendarSync: CalendarSyncService,
    private readonly tokens: BookingTokenClient,
    private readonly calendly: CalendlyApiClient,
    private readonly calcom: CalcomApiClient,
    private readonly captureOutbox: CalendarCaptureOutboxRepository,
  ) {}

  onModuleInit(): void {
    for (const provider of BOOKING_PROVIDERS) {
      this.calendarSync.registerSource(this.createSource(provider));
    }
    this.calendarSync.onSyncCompleted(({ userId, provider }) => {
      if (provider && isBookingProvider(provider)) return;
      void this.runForUser(userId, () => this.rematchUser(userId)).catch((error) => {
        this.logger.warn(`Booking rematch failed for user ${userId}: ${errorMessage(error)}`);
      });
    });
  }

  private createSource(provider: BookingProvider): CalendarSourceDelegate {
    return {
      provider,
      kind: 'booking',
      includeInUserSync: false,
      isConnected: async (userId) => Boolean(await this.getConnection(userId, provider)),
      sync: (userId, organizationId, options) =>
        this.syncConnection(userId, provider, organizationId, options),
      activate: async (userId, organizationId) => {
        void this.syncConnection(userId, provider, organizationId, {
          reason: 'connect',
          force: true,
        }).catch((error) => {
          this.logger.warn(
            `${provider} backfill failed for user ${userId}: ${errorMessage(error)}`,
          );
        });
      },
      cleanup: (userId) => this.cleanup(userId, provider),
    };
  }

  /** Serializes booking work per user so webhooks, polls and rematches never race. */
  private runForUser<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.userQueues.get(userId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.userQueues.set(userId, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.userQueues.get(userId) === next) this.userQueues.delete(userId);
      });
    return next;
  }

  private async getConnection(
    userId: string,
    provider: BookingProvider,
    connectionId?: string,
  ): Promise<BookingProviderConnection | null> {
    const [connection] = await this.drizzle.db
      .select()
      .from(bookingProviderConnections)
      .where(
        and(
          eq(bookingProviderConnections.userId, userId),
          eq(bookingProviderConnections.provider, provider),
          ...(connectionId ? [eq(bookingProviderConnections.id, connectionId)] : []),
        ),
      )
      .limit(1);
    return connection ?? null;
  }

  // ---------------------------------------------------------------------------
  // Webhooks
  // ---------------------------------------------------------------------------

  /**
   * Validates and enqueues a gateway-verified webhook, returning before any
   * provider API call so the gateway can ack within its deadline. Processing
   * re-derives state from the provider, so redeliveries are idempotent.
   */
  async acceptWebhook(
    request: BookingWebhookRequest,
  ): Promise<{ accepted: boolean; queued: boolean; reason?: string }> {
    const parsed =
      request.provider === 'calendly'
        ? parseCalendlyWebhook(request.payload)
        : parseCalcomWebhook(request.payload);
    if (!parsed) return { accepted: false, queued: false, reason: 'ignored_event' };

    const connection = await this.getConnection(
      request.userId,
      request.provider,
      request.connectionId,
    );
    if (!connection) return { accepted: false, queued: false, reason: 'unknown_connection' };

    void this.runForUser(request.userId, () =>
      request.provider === 'calendly'
        ? this.processCalendlyWebhook(
            connection,
            parsed as ParsedCalendlyWebhook,
            request.organizationId,
          )
        : this.processCalcomWebhook(
            connection,
            parsed as ParsedCalcomWebhook,
            request.organizationId,
          ),
    ).catch((error) => {
      this.logger.warn(
        `${request.provider} webhook processing failed for connection ${connection.id}: ${errorMessage(error)}`,
      );
    });
    return { accepted: true, queued: true };
  }

  private async processCalendlyWebhook(
    connection: BookingProviderConnection,
    parsed: ParsedCalendlyWebhook,
    organizationHint: string | null,
  ): Promise<void> {
    let event: CalendlyScheduledEvent | null = parsed.invitee.scheduled_event ?? null;
    let invitees: CalendlyInvitee[] = [parsed.invitee];
    try {
      const accessToken = await this.tokens.getAccessToken('calendly', connection.userId);
      event = await this.calendly.getScheduledEvent(accessToken, parsed.scheduledEventUuid);
      invitees = await this.calendly.listInvitees(accessToken, parsed.scheduledEventUuid);
    } catch (error) {
      if (!event) throw error;
      this.logger.warn(
        `Calendly lookup failed for scheduled event ${parsed.scheduledEventUuid}; using webhook payload: ${errorMessage(error)}`,
      );
    }
    if (!event) return;
    const booking = normalizeCalendlyBooking(event, invitees);
    if (!isCalendlyEventOwnedBy(booking, connection.externalUserId)) {
      this.logger.debug(`Ignoring Calendly event not hosted by connection ${connection.id}`);
      return;
    }
    await this.ingest(connection, booking, organizationHint);
  }

  private async processCalcomWebhook(
    connection: BookingProviderConnection,
    parsed: ParsedCalcomWebhook,
    organizationHint: string | null,
  ): Promise<void> {
    let references: CalcomBookingReference[] = [];
    if (parsed.trigger !== 'BOOKING_CANCELLED' && parsed.trigger !== 'BOOKING_REJECTED') {
      try {
        const accessToken = await this.tokens.getAccessToken('calcom', connection.userId);
        references = await this.calcom.getBookingReferences(accessToken, parsed.booking.uid ?? '');
      } catch (error) {
        this.logger.warn(`Cal.com references lookup failed: ${errorMessage(error)}`);
      }
    }
    const booking = normalizeCalcomWebhookBooking(parsed, references);
    if (!isCalcomBookingOwnedBy(booking, connection.externalUserId)) {
      this.logger.debug(`Ignoring Cal.com booking not hosted by connection ${connection.id}`);
      return;
    }
    await this.ingest(connection, booking, organizationHint);

    if (parsed.trigger === 'BOOKING_RESCHEDULED' && booking.rescheduledFromExternalId) {
      await this.markRescheduledAway(connection, booking.rescheduledFromExternalId);
    }
  }

  /**
   * Re-reads one booking from the provider and upserts it, so a booking change
   * made from Collabute shows up immediately. Returns the stored row.
   */
  async refreshBooking(
    userId: string,
    provider: BookingProvider,
    externalBookingId: string,
  ): Promise<CalendarBooking | null> {
    return this.runForUser(userId, async () => {
      const connection = await this.getConnection(userId, provider);
      if (!connection) return null;
      const accessToken = await this.tokens.getAccessToken(provider, userId);
      let booking: NormalizedBooking | null = null;
      if (provider === 'calendly') {
        const event = await this.calendly.getScheduledEvent(accessToken, externalBookingId);
        const invitees = await this.calendly.listInvitees(accessToken, externalBookingId);
        booking = normalizeCalendlyBooking(event, invitees);
      } else {
        const apiBooking = await this.calcom.getBooking(accessToken, externalBookingId);
        if (!apiBooking) return null;
        const references = await this.calcom
          .getBookingReferences(accessToken, externalBookingId)
          .catch((): CalcomBookingReference[] => []);
        booking = normalizeCalcomApiBooking(apiBooking, references);
      }
      const row = await this.ingest(connection, booking, connection.organizationId);
      if (provider === 'calcom' && booking.rescheduledFromExternalId) {
        await this.markRescheduledAway(connection, booking.rescheduledFromExternalId);
      }
      return row;
    });
  }

  private async markRescheduledAway(
    connection: BookingProviderConnection,
    previousExternalBookingId: string,
  ): Promise<void> {
    const [previous] = await this.drizzle.db
      .update(calendarBookings)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(calendarBookings.userId, connection.userId),
          eq(calendarBookings.provider, connection.provider),
          eq(calendarBookings.externalBookingId, previousExternalBookingId),
        ),
      )
      .returning();
    if (previous)
      await this.reconcileBooking(previous, this.connectedCalendarProbe(previous.userId));
  }

  // ---------------------------------------------------------------------------
  // Ingestion and reconciliation
  // ---------------------------------------------------------------------------

  private async resolveOrganization(
    connection: BookingProviderConnection,
    hint: string | null | undefined,
  ): Promise<string | null> {
    return resolveUserOrganizationId(
      this.drizzle.db,
      connection.userId,
      connection.organizationId ?? hint ?? null,
    );
  }

  /** Upserts the booking (idempotent on user+provider+externalBookingId) and reconciles it. */
  async ingest(
    connection: BookingProviderConnection,
    booking: NormalizedBooking,
    organizationHint: string | null | undefined,
    probe: ConnectedCalendarProbe = this.connectedCalendarProbe(connection.userId),
  ): Promise<CalendarBooking | null> {
    if (
      !booking.externalBookingId ||
      !isValidDate(booking.startTime) ||
      !isValidDate(booking.endTime)
    ) {
      this.logger.warn(`Skipping ${booking.provider} booking without identity or valid times`);
      return null;
    }
    const organizationId = await this.resolveOrganization(connection, organizationHint);
    if (!organizationId) {
      this.logger.warn(
        `Skipping ${booking.provider} booking for user ${connection.userId}: no organization`,
      );
      return null;
    }

    let rescheduledFromBookingId: string | null = null;
    if (booking.rescheduledFromExternalId) {
      const [previous] = await this.drizzle.db
        .select({ id: calendarBookings.id })
        .from(calendarBookings)
        .where(
          and(
            eq(calendarBookings.userId, connection.userId),
            eq(calendarBookings.provider, booking.provider),
            eq(calendarBookings.externalBookingId, booking.rescheduledFromExternalId),
          ),
        )
        .limit(1);
      rescheduledFromBookingId = previous?.id ?? null;
    }

    const values = {
      userId: connection.userId,
      organizationId,
      connectionId: connection.id,
      provider: booking.provider,
      externalBookingId: booking.externalBookingId,
      externalEventTypeId: booking.externalEventTypeId,
      eventTypeName: booking.eventTypeName,
      title: booking.title,
      status: booking.status,
      startTime: booking.startTime,
      endTime: booking.endTime,
      meetingUrl: booking.meetingUrl,
      location: booking.location,
      invitees: booking.invitees,
      formAnswers: booking.formAnswers,
      cancelUrl: booking.cancelUrl,
      rescheduleUrl: booking.rescheduleUrl,
      cancelReason: booking.cancelReason,
      rescheduledFromBookingId,
      externalCalendarEventId: booking.externalCalendarEventIds[0] ?? null,
      providerUpdatedAt: booking.providerUpdatedAt,
    };

    const [row] = await this.drizzle.db
      .insert(calendarBookings)
      .values(values)
      .onConflictDoUpdate({
        target: [
          calendarBookings.userId,
          calendarBookings.provider,
          calendarBookings.externalBookingId,
        ],
        set: {
          organizationId: values.organizationId,
          connectionId: values.connectionId,
          externalEventTypeId: sql`coalesce(excluded.external_event_type_id, ${calendarBookings.externalEventTypeId})`,
          eventTypeName: sql`coalesce(excluded.event_type_name, ${calendarBookings.eventTypeName})`,
          title: values.title,
          // Cancelled and rejected bookings never come back; late deliveries must not revive them.
          status: sql`case when ${calendarBookings.status} in ('cancelled', 'rejected') then ${calendarBookings.status} else excluded.status end`,
          startTime: values.startTime,
          endTime: values.endTime,
          meetingUrl: sql`coalesce(excluded.meeting_url, ${calendarBookings.meetingUrl})`,
          location: sql`coalesce(excluded.location, ${calendarBookings.location})`,
          invitees: values.invitees,
          formAnswers: sql`case when jsonb_array_length(excluded.form_answers) > 0 then excluded.form_answers else ${calendarBookings.formAnswers} end`,
          cancelUrl: sql`coalesce(excluded.cancel_url, ${calendarBookings.cancelUrl})`,
          rescheduleUrl: sql`coalesce(excluded.reschedule_url, ${calendarBookings.rescheduleUrl})`,
          cancelReason: sql`coalesce(excluded.cancel_reason, ${calendarBookings.cancelReason})`,
          rescheduledFromBookingId: sql`coalesce(excluded.rescheduled_from_booking_id, ${calendarBookings.rescheduledFromBookingId})`,
          externalCalendarEventId: sql`coalesce(excluded.external_calendar_event_id, ${calendarBookings.externalCalendarEventId})`,
          providerUpdatedAt: values.providerUpdatedAt,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (!row) return null;

    await this.reconcileBooking(row, probe, booking.externalCalendarEventIds);
    return row;
  }

  private connectedCalendarProbe(userId: string): ConnectedCalendarProbe {
    let cached: Promise<boolean> | null = null;
    return () => {
      cached ??= this.calendarSync.hasConnectedCalendar(userId);
      return cached;
    };
  }

  /**
   * Links a booking to its calendar event, or keeps a fallback event when the
   * user has no calendar. Only fallback rows are ever created or cancelled
   * here; matched calendar events belong to their calendar provider.
   */
  async reconcileBooking(
    booking: CalendarBooking,
    hasConnectedCalendar: ConnectedCalendarProbe,
    externalCalendarEventIds: string[] = [],
  ): Promise<void> {
    const live = booking.status === 'active' || booking.status === 'pending';
    const candidates = live ? await this.loadMatchCandidates(booking) : [];
    const match = matchBookingToCalendarEvent(
      {
        userId: booking.userId,
        startTime: booking.startTime,
        externalCalendarEventIds: Array.from(
          new Set(
            [...externalCalendarEventIds, booking.externalCalendarEventId].filter(
              (id): id is string => Boolean(id),
            ),
          ),
        ),
        inviteeEmails: booking.invitees.map((invitee) => invitee.email),
        meetingUrl: booking.meetingUrl,
      },
      candidates,
    );

    const plan = await planBookingReconciliation({
      status: booking.status,
      matchedEventId: match?.event.id ?? null,
      currentMatchedEventId: booking.matchedCalendarEventId,
      hasFallback: Boolean(booking.fallbackCalendarEventId),
      hasConnectedCalendar,
    });

    if (plan.cancelFallback) await this.cancelFallback(booking);
    if (plan.upsertFallback) await this.upsertFallback(booking);
    if (plan.matchedCalendarEventId !== undefined || plan.clearFallbackPointer) {
      await this.drizzle.db
        .update(calendarBookings)
        .set({
          ...(plan.matchedCalendarEventId !== undefined
            ? { matchedCalendarEventId: plan.matchedCalendarEventId }
            : {}),
          ...(plan.clearFallbackPointer ? { fallbackCalendarEventId: null } : {}),
        })
        .where(eq(calendarBookings.id, booking.id));
    }
  }

  private async loadMatchCandidates(booking: CalendarBooking): Promise<BookingMatchCandidate[]> {
    return this.drizzle.db
      .select({
        id: calendarEvents.id,
        userId: calendarEvents.userId,
        provider: calendarEvents.provider,
        externalEventId: calendarEvents.externalEventId,
        externalCalendarId: calendarEvents.externalCalendarId,
        startTime: calendarEvents.startTime,
        meetingUrl: calendarEvents.meetingUrl,
        attendees: calendarEvents.attendees,
        eventStatus: calendarEvents.eventStatus,
      })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, booking.userId),
          notInArray(calendarEvents.provider, [...BOOKING_PROVIDERS]),
          gte(
            calendarEvents.startTime,
            new Date(booking.startTime.getTime() - MATCH_CANDIDATE_WINDOW_MS),
          ),
          lte(
            calendarEvents.startTime,
            new Date(booking.startTime.getTime() + MATCH_CANDIDATE_WINDOW_MS),
          ),
        ),
      )
      .limit(500);
  }

  private fallbackEvent(booking: CalendarBooking): NormalizedCalendarEvent {
    return {
      externalEventId: booking.externalBookingId,
      externalCalendarId: FALLBACK_EXTERNAL_CALENDAR_ID,
      title: booking.title,
      description: null,
      startTime: booking.startTime,
      endTime: booking.endTime,
      meetingUrl: booking.meetingUrl,
      sourceUrl: null,
      organizerEmail: null,
      organizerDisplayName: null,
      organizerIsSelf: true,
      selfAttendeeEmail: null,
      selfResponseStatus: null,
      attendees: booking.invitees.map((invitee) => invitee.email),
      attendeeProfiles: booking.invitees.map((invitee) => ({
        email: invitee.email,
        displayName: invitee.name,
        avatarUrl: null,
      })),
      location: booking.location,
      eventStatus: 'confirmed',
    };
  }

  private async upsertFallback(booking: CalendarBooking): Promise<void> {
    const state = await this.calendarSync.ensureProviderSyncState(
      booking.userId,
      booking.provider,
      booking.organizationId,
    );
    if (state.watchStatus === DISABLED_WATCH_STATUS) return;
    if (state.organizationId !== booking.organizationId) {
      this.logger.warn(
        `Skipping ${booking.provider} fallback event: booking organization differs from connection`,
      );
      return;
    }
    const result = await this.calendarSync.applyNormalizedChanges(
      booking.userId,
      booking.organizationId,
      booking.provider,
      [{ kind: 'upsert', event: this.fallbackEvent(booking) }],
    );
    if (result.errors.length) {
      this.logger.warn(`Fallback event write failed for booking ${booking.id}`);
      return;
    }
    const [event] = await this.drizzle.db
      .select({ id: calendarEvents.id })
      .from(calendarEvents)
      .where(
        and(
          eq(calendarEvents.userId, booking.userId),
          eq(calendarEvents.organizationId, booking.organizationId),
          eq(calendarEvents.provider, booking.provider),
          eq(calendarEvents.externalEventId, booking.externalBookingId),
        ),
      )
      .limit(1);
    if (event && event.id !== booking.fallbackCalendarEventId) {
      await this.drizzle.db
        .update(calendarBookings)
        .set({ fallbackCalendarEventId: event.id })
        .where(eq(calendarBookings.id, booking.id));
    }
  }

  private async cancelFallback(booking: CalendarBooking): Promise<void> {
    if (!booking.fallbackCalendarEventId) return;
    await this.calendarSync.applyNormalizedChanges(
      booking.userId,
      booking.organizationId,
      booking.provider,
      [{ kind: 'cancel', externalEventId: booking.externalBookingId }],
    );
  }

  /** Re-runs matching for the user's upcoming bookings after a calendar sync. */
  async rematchUser(userId: string): Promise<void> {
    const bookings = await this.drizzle.db
      .select()
      .from(calendarBookings)
      .where(
        and(
          eq(calendarBookings.userId, userId),
          gte(calendarBookings.endTime, new Date(Date.now() - 60 * 60 * 1000)),
          inArray(calendarBookings.status, ['active', 'pending']),
        ),
      )
      .orderBy(asc(calendarBookings.startTime))
      .limit(REMATCH_LIMIT);
    if (bookings.length === 0) return;
    const probe = this.connectedCalendarProbe(userId);
    for (const booking of bookings) {
      try {
        await this.reconcileBooking(booking, probe);
      } catch (error) {
        this.logger.warn(`Booking ${booking.id} rematch failed: ${errorMessage(error)}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Backfill and polling
  // ---------------------------------------------------------------------------

  syncConnection(
    userId: string,
    provider: BookingProvider,
    organizationId: string | undefined,
    options: CalendarSourceSyncOptions,
  ): Promise<SyncResult> {
    const key = `${userId}:${provider}`;
    const existing = this.inFlightSyncs.get(key);
    if (existing) return existing;
    const promise = this.runForUser(userId, () =>
      this.backfill(userId, provider, organizationId, options),
    ).finally(() => this.inFlightSyncs.delete(key));
    this.inFlightSyncs.set(key, promise);
    return promise;
  }

  private async backfill(
    userId: string,
    provider: BookingProvider,
    organizationHint: string | undefined,
    _options: CalendarSourceSyncOptions,
  ): Promise<SyncResult> {
    const result = emptyResult();
    const connection = await this.getConnection(userId, provider);
    if (!connection) {
      result.errors.push(`No ${provider} connection`);
      return result;
    }
    const syncState = await this.calendarSync.getProviderSyncState(userId, provider);
    if (syncState?.watchStatus === DISABLED_WATCH_STATUS || connection.status !== 'active') {
      result.freshness = await this.calendarSync.getFreshnessStatus(userId, provider);
      return result;
    }
    const organizationId = await this.resolveOrganization(
      connection,
      organizationHint ?? syncState?.organizationId ?? null,
    );
    if (!organizationId) {
      result.errors.push(`${provider} sync requires organization identity`);
      return result;
    }
    await this.calendarSync.ensureProviderSyncState(userId, provider, organizationId);

    const now = new Date();
    const window = {
      start: new Date(now.getTime() - WINDOW_LOOKBACK_MS),
      end: new Date(now.getTime() + WINDOW_LOOKAHEAD_MS),
    };
    const nextSyncAt = new Date(
      now.getTime() +
        (connection.webhookStatus === 'active'
          ? POLL_INTERVAL_WITH_WEBHOOK_MS
          : POLL_INTERVAL_WITHOUT_WEBHOOK_MS),
    );

    let accessToken: string;
    try {
      accessToken = await this.tokens.getAccessToken(provider, userId);
    } catch (error) {
      const message = errorMessage(error);
      result.errors.push(message);
      if (error instanceof BookingTokenUnavailableError && error.retryable) {
        await this.calendarSync.recordSourceSyncFailure(userId, provider, organizationId, message);
      } else {
        result.freshness = await this.calendarSync.finalizeSourceSync(
          userId,
          provider,
          organizationId,
          { errors: result.errors, nextSyncAt },
        );
      }
      return result;
    }

    const probe = this.connectedCalendarProbe(userId);
    try {
      const bookings =
        provider === 'calendly'
          ? await this.fetchCalendlyBookings(connection, accessToken, window)
          : await this.fetchCalcomBookings(connection, accessToken, window);
      for (const booking of bookings) {
        try {
          const row = await this.ingest(connection, booking, organizationId, probe);
          if (row) result.synced++;
        } catch (error) {
          result.errors.push(
            `Failed to ingest ${provider} booking ${booking.externalBookingId}: ${errorMessage(error)}`,
          );
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      result.errors.push(message);
      this.logger.warn(`${provider} backfill failed for user ${userId}: ${message}`);
    }

    result.freshness = await this.calendarSync.finalizeSourceSync(
      userId,
      provider,
      organizationId,
      { errors: result.errors, nextSyncAt },
    );
    this.logger.log(
      `Synced ${result.synced} ${provider} bookings for user ${userId} (errors: ${result.errors.length})`,
    );
    return result;
  }

  private async existingBookings(
    userId: string,
    provider: BookingProvider,
  ): Promise<Map<string, CalendarBooking>> {
    const rows = await this.drizzle.db
      .select()
      .from(calendarBookings)
      .where(and(eq(calendarBookings.userId, userId), eq(calendarBookings.provider, provider)));
    return new Map(rows.map((row) => [row.externalBookingId, row]));
  }

  private async fetchCalendlyBookings(
    connection: BookingProviderConnection,
    accessToken: string,
    window: { start: Date; end: Date },
  ): Promise<NormalizedBooking[]> {
    const existing = await this.existingBookings(connection.userId, 'calendly');
    const events = [
      ...(await this.calendly.listScheduledEvents(accessToken, {
        userUri: connection.externalUserId,
        minStart: window.start,
        maxStart: window.end,
        status: 'active',
      })),
      ...(await this.calendly.listScheduledEvents(accessToken, {
        userUri: connection.externalUserId,
        minStart: window.start,
        maxStart: window.end,
        status: 'canceled',
      })),
    ];

    const bookings: NormalizedBooking[] = [];
    for (const event of events) {
      const shallow = normalizeCalendlyBooking(event, []);
      if (!isCalendlyEventOwnedBy(shallow, connection.externalUserId)) continue;
      const known = existing.get(shallow.externalBookingId);
      if (
        known &&
        shallow.providerUpdatedAt &&
        known.providerUpdatedAt &&
        known.providerUpdatedAt.getTime() >= shallow.providerUpdatedAt.getTime()
      ) {
        continue;
      }
      try {
        const invitees = await this.calendly.listInvitees(accessToken, shallow.externalBookingId);
        bookings.push(normalizeCalendlyBooking(event, invitees));
      } catch (error) {
        if (error instanceof BookingApiError && error.status === 404) continue;
        throw error;
      }
    }
    return bookings;
  }

  private async fetchCalcomBookings(
    connection: BookingProviderConnection,
    accessToken: string,
    window: { start: Date; end: Date },
  ): Promise<NormalizedBooking[]> {
    const existing = await this.existingBookings(connection.userId, 'calcom');
    const apiBookings = await this.calcom.listBookings(accessToken, {
      afterStart: window.start,
      beforeEnd: window.end,
    });
    const bookings: NormalizedBooking[] = [];
    for (const apiBooking of apiBookings) {
      const shallow = normalizeCalcomApiBooking(apiBooking);
      if (!isCalcomBookingOwnedBy(shallow, connection.externalUserId)) continue;
      const known = existing.get(shallow.externalBookingId);
      let references: CalcomBookingReference[] = [];
      if (!known?.externalCalendarEventId && shallow.status !== 'cancelled') {
        try {
          references = await this.calcom.getBookingReferences(accessToken, apiBooking.uid);
        } catch (error) {
          this.logger.debug(`Cal.com references lookup failed: ${errorMessage(error)}`);
        }
      }
      bookings.push(normalizeCalcomApiBooking(apiBooking, references));
    }
    return bookings;
  }

  /** Scheduler entry point: polls booking connections whose next sync is due. */
  async pollDueConnections(now = new Date()): Promise<{ connections: number; errors: number }> {
    const connections = await this.drizzle.db
      .select({
        userId: bookingProviderConnections.userId,
        provider: bookingProviderConnections.provider,
        organizationId: bookingProviderConnections.organizationId,
      })
      .from(bookingProviderConnections)
      .where(eq(bookingProviderConnections.status, 'active'));
    if (connections.length === 0) return { connections: 0, errors: 0 };

    const states = await this.drizzle.db
      .select({
        userId: calendarSyncState.userId,
        provider: calendarSyncState.provider,
        nextSyncAt: calendarSyncState.nextSyncAt,
        watchStatus: calendarSyncState.watchStatus,
        organizationId: calendarSyncState.organizationId,
      })
      .from(calendarSyncState)
      .where(
        and(
          inArray(calendarSyncState.provider, [...BOOKING_PROVIDERS]),
          inArray(
            calendarSyncState.userId,
            connections.map((connection) => connection.userId),
          ),
        ),
      );
    const stateByKey = new Map(states.map((state) => [`${state.userId}:${state.provider}`, state]));
    const dueBefore = now.getTime() + 60_000;

    const startedAt = Date.now();
    let processed = 0;
    let errors = 0;
    for (const connection of connections) {
      const state = stateByKey.get(`${connection.userId}:${connection.provider}`);
      if (state?.watchStatus === DISABLED_WATCH_STATUS) continue;
      if (state?.nextSyncAt && state.nextSyncAt.getTime() > dueBefore) continue;
      if (Date.now() - startedAt > POLL_TIME_BUDGET_MS) break;
      processed++;
      try {
        const result = await this.calendarSync.syncUserCalendar(
          connection.userId,
          connection.organizationId ?? state?.organizationId ?? undefined,
          connection.provider,
        );
        if (result.errors.length) errors++;
      } catch (error) {
        errors++;
        this.logger.warn(
          `${connection.provider} poll failed for user ${connection.userId}: ${errorMessage(error)}`,
        );
      }
    }
    return { connections: processed, errors };
  }

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------

  /**
   * Disconnect cleanup: tombstones the provider's fallback events. Booking rows
   * are removed by the gateway's cascade when it deletes the connection.
   */
  async cleanup(userId: string, provider: BookingProvider): Promise<void> {
    await this.calendarSync.disableSourceProvider(userId, provider);
    const organizations = await this.drizzle.db
      .selectDistinct({ organizationId: calendarEvents.organizationId })
      .from(calendarEvents)
      .where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.provider, provider)));
    for (const { organizationId } of organizations) {
      await this.captureOutbox.cancelProviderEvents({
        userId,
        organizationId,
        provider,
        reason: 'INTEGRATION_DISCONNECTED',
      });
    }
  }
}
