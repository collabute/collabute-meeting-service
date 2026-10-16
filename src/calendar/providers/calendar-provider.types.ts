import type { CalendarProvider, CalendarSyncState } from '../../database';
import type { CalendarAttendeeProfile, SyncResult } from '../calendar.types';

export const CALENDAR_ACCESS_UNAVAILABLE_ERROR = 'calendar_unavailable';

export class CalendarAccessUnavailableError extends Error {
  constructor(provider: CalendarProvider, status: number) {
    super(`${CALENDAR_ACCESS_UNAVAILABLE_ERROR}: ${provider} calendar access denied (${status})`);
    this.name = 'CalendarAccessUnavailableError';
  }
}

/** Providers that authenticate with a gateway-held OAuth token and push changes via webhooks. */
export type OAuthCalendarProvider = 'google' | 'outlook';

export const OAUTH_CALENDAR_PROVIDERS: readonly OAuthCalendarProvider[] = ['google', 'outlook'];

export function isOAuthCalendarProvider(
  provider: CalendarProvider | string | null | undefined,
): provider is OAuthCalendarProvider {
  return provider === 'google' || provider === 'outlook';
}

/**
 * Provider-independent shape of one calendar event (or one occurrence of a
 * recurring event) ready to be persisted into calendar_events.
 */
export interface NormalizedCalendarEvent {
  externalEventId: string;
  externalCalendarId: string;
  title: string;
  description: string | null;
  startTime: Date;
  endTime: Date;
  meetingUrl: string | null;
  sourceUrl: string | null;
  organizerEmail: string | null;
  organizerDisplayName: string | null;
  organizerIsSelf: boolean;
  selfAttendeeEmail: string | null;
  selfResponseStatus: string | null;
  attendees: string[];
  attendeeProfiles: CalendarAttendeeProfile[];
  location: string | null;
  eventStatus: string;
  /** Only providers that expand recurrences locally set these. */
  recurrence?: {
    recurringEventId: string | null;
    originalStartTime: Date | null;
    recurrenceRule: string | null;
  };
}

export type NormalizedCalendarChange =
  | { kind: 'upsert'; event: NormalizedCalendarEvent }
  | { kind: 'cancel'; externalEventId: string };

export type UpsertCalendarEventResult = 'created' | 'updated' | 'deleted' | 'skipped';

export interface ProviderWatchRegistration {
  values: Pick<
    CalendarSyncState,
    'watchChannelId' | 'watchResourceId' | 'watchResourceUri' | 'watchVerificationToken'
  > & { watchExpiresAt: Date };
  compensate: () => Promise<void>;
}

export type ProviderWatchCreateResult =
  | { ok: true; registration: ProviderWatchRegistration }
  | { ok: false; status: number; errorText: string };

export interface ProviderWatchFailure {
  watchStatus: string;
  watchLastError: string;
  error: Error;
}

export interface CalendarProviderAdapterMessages {
  watchDisabledDuringRegistration: string;
  watchRegistered: string;
}

/**
 * Seam for OAuth-backed calendar providers (Google, Outlook). Each adapter owns
 * the provider's HTTP API surface and normalization; CalendarSyncService owns
 * persistence, sync-state fencing and capture reconciliation.
 */
export interface CalendarProviderAdapter<TRaw> {
  readonly provider: OAuthCalendarProvider;
  readonly label: string;
  /** Gateway path that returns an access token for this provider. */
  readonly accessTokenPath: string;
  /** Final segment of the public webhook URL. */
  readonly webhookPath: string;
  readonly messages: CalendarProviderAdapterMessages;

  fetchEvents(
    accessToken: string,
    syncToken?: string,
  ): Promise<{
    items: TRaw[];
    syncToken: string | null;
  }>;
  eventId(raw: TRaw): string;
  isCancelled(raw: TRaw): boolean;
  normalize(
    raw: TRaw,
    context: { userId: string; accessToken: string },
  ): Promise<NormalizedCalendarEvent | null>;

  hasWatchIdentity(state: CalendarSyncState | null | undefined): boolean;
  createWatch(
    accessToken: string,
    input: { userId: string; webhookAddress: string; now: Date },
  ): Promise<ProviderWatchCreateResult>;
  watchRegistrationFailure(status: number, errorText: string): ProviderWatchFailure;
  stopWatch(accessToken: string, state: CalendarSyncState, userId: string): Promise<void>;
  missingStopTokenMessage(userId: string): string;
}

export interface CalendarSourceSyncOptions {
  reason: 'manual' | 'scheduled' | 'connect' | 'webhook' | 'freshness';
  force?: boolean;
}

export interface CalendarSourceCleanupOptions {
  accountId?: string;
}

/**
 * Seam for providers that run their own sync engine (CalDAV polling, booking
 * tools). They register with CalendarSyncService at module init so the shared
 * entry points (manual sync, register-watch, cleanup, scheduled sync) can
 * dispatch to them without provider-specific branches.
 */
export interface CalendarSourceDelegate {
  readonly provider: Exclude<CalendarProvider, OAuthCalendarProvider>;
  /** 'calendar' sources count as a connected calendar for booking fallback decisions. */
  readonly kind: 'calendar' | 'booking';
  /** Whether POST /calendar/sync (all providers) should include this source. */
  readonly includeInUserSync: boolean;
  isConnected(userId: string): Promise<boolean>;
  sync(
    userId: string,
    organizationId: string | undefined,
    options: CalendarSourceSyncOptions,
  ): Promise<SyncResult>;
  activate(userId: string, organizationId: string | undefined): Promise<void>;
  cleanup(userId: string, options: CalendarSourceCleanupOptions): Promise<void>;
  forceFullSync?(userId: string): Promise<void>;
}

export type CalendarSyncCompletedListener = (input: {
  userId: string;
  organizationId: string | undefined;
  provider: CalendarProvider | undefined;
}) => Promise<void> | void;
