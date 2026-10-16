import { relations, sql, type InferSelectModel } from 'drizzle-orm';
import {
  pgTable,
  text,
  timestamp,
  boolean,
  jsonb,
  index,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { organization, user } from './auth';
import { calendarEvents } from './calendar';
import { createId } from './utils';

export type CaldavServerPreset = 'icloud' | 'fastmail' | 'yahoo' | 'zoho' | 'nextcloud' | 'generic';

export type CalendarConnectionStatus = 'active' | 'needs_reauth' | 'error';

/**
 * A CalDAV account (iCloud, Fastmail, Nextcloud, ...) connected with a username
 * and an app-specific password. A user may connect more than one account.
 */
export const caldavAccounts = pgTable(
  'caldav_accounts',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').references(() => organization.id, {
      onDelete: 'cascade',
    }),

    serverPreset: text('server_preset').$type<CaldavServerPreset>().notNull().default('generic'),
    // Root URL the user (or the preset) supplied, and the URLs discovery resolved.
    serverUrl: text('server_url').notNull(),
    principalUrl: text('principal_url'),
    calendarHomeUrl: text('calendar_home_url'),

    username: text('username').notNull(),
    // TokenEncryptionService output. Never returned to clients or logged.
    passwordEncrypted: text('password_encrypted').notNull(),
    email: text('email'),
    displayName: text('display_name'),

    status: text('status').$type<CalendarConnectionStatus>().notNull().default('active'),
    lastError: text('last_error'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userServerUsernameUnique: unique('caldav_accounts_user_server_username_unique').on(
      table.userId,
      table.serverUrl,
      table.username,
    ),
    userIdIdx: index('caldav_accounts_user_id_idx').on(table.userId),
  }),
);

/**
 * Calendars discovered on a CalDAV account. The user picks which ones sync;
 * one may be marked as the default target for agent-created events.
 */
export const caldavCalendars = pgTable(
  'caldav_calendars',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    accountId: text('account_id')
      .notNull()
      .references(() => caldavAccounts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),

    url: text('url').notNull(),
    displayName: text('display_name'),
    color: text('color'),
    timezone: text('timezone'),
    readOnly: boolean('read_only').notNull().default(false),

    syncEnabled: boolean('sync_enabled').notNull().default(true),
    isDefaultForWrites: boolean('is_default_for_writes').notNull().default(false),

    // RFC 6578 sync-token when the server supports it; ctag otherwise.
    syncToken: text('sync_token'),
    ctag: text('ctag'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastError: text('last_error'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    accountUrlUnique: unique('caldav_calendars_account_url_unique').on(table.accountId, table.url),
    userIdIdx: index('caldav_calendars_user_id_idx').on(table.userId),
    // At most one default write calendar per user.
    userDefaultWriteUidx: uniqueIndex('caldav_calendars_user_default_write_uidx')
      .on(table.userId)
      .where(sql`${table.isDefaultForWrites} = true`),
  }),
);

export type BookingProvider = 'calendly' | 'calcom';

/**
 * OAuth connection to a booking tool (Calendly, Cal.com Cloud). Only the
 * connected user's own bookings are synced.
 */
export const bookingProviderConnections = pgTable(
  'booking_provider_connections',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').references(() => organization.id, {
      onDelete: 'cascade',
    }),
    provider: text('provider').$type<BookingProvider>().notNull(),

    // TokenEncryptionService output.
    accessTokenEncrypted: text('access_token_encrypted').notNull(),
    refreshTokenEncrypted: text('refresh_token_encrypted'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    scopes: text('scopes').notNull().default(''),

    // Calendly user URI / Cal.com user id, and the org URI where applicable.
    externalUserId: text('external_user_id').notNull(),
    externalOrganizationId: text('external_organization_id'),
    email: text('email'),
    displayName: text('display_name'),
    // Calendly plan gates webhooks and the Scheduling API.
    planTier: text('plan_tier'),

    webhookSubscriptionId: text('webhook_subscription_id'),
    webhookSecretEncrypted: text('webhook_secret_encrypted'),
    // 'active' | 'unavailable_plan' | 'error' | null (not attempted)
    webhookStatus: text('webhook_status'),

    status: text('status').$type<CalendarConnectionStatus>().notNull().default('active'),
    lastError: text('last_error'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userProviderUnique: unique('booking_provider_connections_user_provider_unique').on(
      table.userId,
      table.provider,
    ),
    providerWebhookIdx: index('booking_provider_connections_provider_webhook_idx').on(
      table.provider,
      table.webhookSubscriptionId,
    ),
  }),
);

/**
 * Short-lived OAuth transaction state for Calendly / Cal.com connections.
 */
export const bookingOAuthStates = pgTable(
  'booking_oauth_states',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    provider: text('provider').$type<BookingProvider>().notNull(),
    stateHash: text('state_hash').notNull().unique(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').references(() => organization.id, {
      onDelete: 'cascade',
    }),
    codeVerifierEncrypted: text('code_verifier_encrypted'),
    redirectUri: text('redirect_uri').notNull(),
    returnTo: text('return_to').notNull(),
    returnUri: text('return_uri').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userCreatedIdx: index('booking_oauth_states_user_created_idx').on(
      table.userId,
      table.createdAt,
    ),
  }),
);

export interface CalendarBookingInvitee {
  name: string | null;
  email: string;
  timezone: string | null;
}

export interface CalendarBookingAnswer {
  question: string;
  answer: string;
}

/**
 * A booking made through Calendly or Cal.com. Linked to the matching synced
 * calendar event when one exists; otherwise it is the event of record.
 */
export const calendarBookings = pgTable(
  'calendar_bookings',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => bookingProviderConnections.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<BookingProvider>().notNull(),

    // Calendly scheduled event UUID / Cal.com booking uid.
    externalBookingId: text('external_booking_id').notNull(),
    externalEventTypeId: text('external_event_type_id'),
    eventTypeName: text('event_type_name'),

    title: text('title').notNull(),
    // 'active' | 'cancelled' | 'pending' | 'rejected'
    status: text('status').notNull(),
    startTime: timestamp('start_time', { withTimezone: true }).notNull(),
    endTime: timestamp('end_time', { withTimezone: true }).notNull(),
    meetingUrl: text('meeting_url'),
    location: text('location'),

    invitees: jsonb('invitees').$type<CalendarBookingInvitee[]>().notNull().default([]),
    // Booking form answers. Personal data: never log.
    formAnswers: jsonb('form_answers').$type<CalendarBookingAnswer[]>().notNull().default([]),

    cancelUrl: text('cancel_url'),
    rescheduleUrl: text('reschedule_url'),
    cancelReason: text('cancel_reason'),
    rescheduledFromBookingId: text('rescheduled_from_booking_id'),

    // Provider-side id of the event it wrote to the host's calendar (Google/
    // Outlook/iCal UID), used to link to calendar_events.
    externalCalendarEventId: text('external_calendar_event_id'),
    matchedCalendarEventId: text('matched_calendar_event_id').references(() => calendarEvents.id, {
      onDelete: 'set null',
    }),
    // Set when this booking created its own calendar_events row because no
    // calendar was connected.
    fallbackCalendarEventId: text('fallback_calendar_event_id').references(
      () => calendarEvents.id,
      { onDelete: 'set null' },
    ),

    providerUpdatedAt: timestamp('provider_updated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userProviderBookingUnique: unique('calendar_bookings_user_provider_booking_unique').on(
      table.userId,
      table.provider,
      table.externalBookingId,
    ),
    userStartIdx: index('calendar_bookings_user_start_idx').on(table.userId, table.startTime),
    matchedEventIdx: index('calendar_bookings_matched_event_idx').on(table.matchedCalendarEventId),
    unmatchedIdx: index('calendar_bookings_unmatched_idx')
      .on(table.userId, table.startTime)
      .where(sql`${table.matchedCalendarEventId} is null`),
  }),
);

export const caldavAccountsRelations = relations(caldavAccounts, ({ one, many }) => ({
  user: one(user, { fields: [caldavAccounts.userId], references: [user.id] }),
  calendars: many(caldavCalendars),
}));

export const caldavCalendarsRelations = relations(caldavCalendars, ({ one }) => ({
  account: one(caldavAccounts, {
    fields: [caldavCalendars.accountId],
    references: [caldavAccounts.id],
  }),
}));

export const bookingProviderConnectionsRelations = relations(
  bookingProviderConnections,
  ({ one, many }) => ({
    user: one(user, { fields: [bookingProviderConnections.userId], references: [user.id] }),
    bookings: many(calendarBookings),
  }),
);

export const calendarBookingsRelations = relations(calendarBookings, ({ one }) => ({
  connection: one(bookingProviderConnections, {
    fields: [calendarBookings.connectionId],
    references: [bookingProviderConnections.id],
  }),
  matchedEvent: one(calendarEvents, {
    fields: [calendarBookings.matchedCalendarEventId],
    references: [calendarEvents.id],
  }),
}));

export type CaldavAccount = InferSelectModel<typeof caldavAccounts>;
export type CaldavCalendar = InferSelectModel<typeof caldavCalendars>;
export type BookingProviderConnection = InferSelectModel<typeof bookingProviderConnections>;
export type BookingOAuthState = InferSelectModel<typeof bookingOAuthStates>;
export type CalendarBooking = InferSelectModel<typeof calendarBookings>;
