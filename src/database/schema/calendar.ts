import {
  pgTable,
  text,
  timestamp,
  index,
  unique,
  boolean,
  jsonb,
  integer,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { relations, sql, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { user, organization } from './auth';
import { meetingCapturePlatformEnum } from './enums';

// calendly / calcom rows exist only as fallback events for users with no
// connected calendar; otherwise bookings enrich the matching calendar event.
export type CalendarProvider = 'google' | 'outlook' | 'caldav' | 'calendly' | 'calcom';

/**
 * Calendar events synced from connected calendar providers.
 * Used for meeting reminders and auto-recording suggestions
 */
export const calendarEvents = pgTable(
  'calendar_events',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    // Provider identifiers
    provider: text('provider').$type<CalendarProvider>().notNull().default('google'),
    externalEventId: text('external_event_id').notNull(),
    externalCalendarId: text('external_calendar_id').notNull().default('primary'),

    // Event details
    title: text('title').notNull(),
    description: text('description'),
    startTime: timestamp('start_time', { withTimezone: true }).notNull(),
    endTime: timestamp('end_time', { withTimezone: true }).notNull(),

    // Meeting link (Google Meet, Zoom, etc.)
    meetingUrl: text('meeting_url'),
    sourceUrl: text('source_url'),
    meetingPlatform: meetingCapturePlatformEnum('meeting_platform'),

    // Provider-normalized ownership and the connected user's attendance state.
    organizerEmail: text('organizer_email'),
    organizerDisplayName: text('organizer_display_name'),
    organizerIsSelf: boolean('organizer_is_self').notNull().default(false),
    selfAttendeeEmail: text('self_attendee_email'),
    // Kept as text because Google/Microsoft may introduce response states.
    selfResponseStatus: text('self_response_status'),
    eventStatus: text('event_status'),

    // Recurrence identity and the occurrence's original scheduled start.
    recurringEventId: text('recurring_event_id'),
    recurrenceRule: text('recurrence_rule'),
    originalStartTime: timestamp('original_start_time', { withTimezone: true }),

    // Detect schedule/link/attendee changes that require bot reconciliation.
    materialFingerprint: text('material_fingerprint'),
    materialChangeVersion: integer('material_change_version').notNull().default(0),
    materialChangedAt: timestamp('material_changed_at', { withTimezone: true }),
    providerUpdatedAt: timestamp('provider_updated_at', { withTimezone: true }),

    // Attendees stored as JSON array of emails
    attendees: text('attendees').array(),

    // Enriched attendee metadata (name + avatar)
    attendeeProfiles: jsonb('attendee_profiles').$type<
      Array<{
        email: string;
        displayName: string | null;
        avatarUrl: string | null;
      }>
    >(),

    // Location (if any)
    location: text('location'),

    // Notification tracking
    reminder10minSentAt: timestamp('reminder_10min_sent_at', {
      withTimezone: true,
    }),
    reminder1minSentAt: timestamp('reminder_1min_sent_at', {
      withTimezone: true,
    }),
    // Pre-meeting Slack/Teams briefing delivery (10-min window), tracked
    // independently of the desktop reminder columns above.
    briefingSentAt: timestamp('briefing_sent_at', {
      withTimezone: true,
    }),

    // Whether user has dismissed/snoozed this event
    isDismissed: boolean('is_dismissed').notNull().default(false),

    // Sync metadata
    syncToken: text('sync_token'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull().defaultNow(),

    // Ownership
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    tenantIdentityUidx: uniqueIndex('calendar_events_id_org_uidx').on(
      table.id,
      table.organizationId,
    ),
    // Unique constraint on user + provider event ID
    userProviderEventUnique: unique('calendar_events_user_provider_event_unique').on(
      table.userId,
      table.provider,
      table.externalEventId,
    ),
    // Index for querying upcoming events
    userStartTimeIdx: index('calendar_events_user_start_time_idx').on(
      table.userId,
      table.startTime,
    ),
    // Index for reminder queries
    startTimeIdx: index('calendar_events_start_time_idx').on(table.startTime),
    // Index for organization queries
    organizationIdIdx: index('calendar_events_organization_id_idx').on(table.organizationId),
    organizationMaterialChangeIdx: index('calendar_events_org_material_change_idx').on(
      table.organizationId,
      table.materialChangedAt,
    ),
    recurringEventIdx: index('calendar_events_recurring_event_idx').on(
      table.organizationId,
      table.provider,
      table.recurringEventId,
    ),
    recurringOccurrenceUidx: uniqueIndex('calendar_events_recurring_occurrence_uidx')
      .on(
        table.organizationId,
        table.userId,
        table.provider,
        table.externalCalendarId,
        table.recurringEventId,
        table.originalStartTime,
      )
      .where(sql`${table.recurringEventId} is not null and ${table.originalStartTime} is not null`),
    organizationStatusStartIdx: index('calendar_events_org_status_start_idx').on(
      table.organizationId,
      table.eventStatus,
      table.startTime,
    ),
    materialChangeVersionCheck: check(
      'calendar_events_material_change_version_check',
      sql`${table.materialChangeVersion} >= 0`,
    ),
    softCancellationCheck: check(
      'calendar_events_soft_cancellation_check',
      sql`lower(trim(coalesce(${table.eventStatus}, ''))) not in ('cancelled', 'canceled', 'deleted') or (${table.isDismissed} = true and ${table.materialChangedAt} is not null and ${table.materialChangeVersion} > 0)`,
    ),
  }),
);

export const calendarEventsRelations = relations(calendarEvents, ({ one }) => ({
  user: one(user, {
    fields: [calendarEvents.userId],
    references: [user.id],
  }),
  organization: one(organization, {
    fields: [calendarEvents.organizationId],
    references: [organization.id],
  }),
}));

/**
 * Tracks calendar sync state per user and provider.
 * Stores incremental sync tokens for efficient syncing.
 */
export const calendarSyncState = pgTable(
  'calendar_provider_sync_state',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    userId: text('user_id').notNull(),
    provider: text('provider').$type<CalendarProvider>().notNull().default('google'),

    organizationId: text('organization_id'),

    // Provider sync/delta token for incremental sync
    syncToken: text('sync_token'),

    // Last successful sync
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),

    // Next scheduled sync
    nextSyncAt: timestamp('next_sync_at', { withTimezone: true }),

    // Watch/webhook state
    lastWebhookAt: timestamp('last_webhook_at', { withTimezone: true }),
    watchChannelId: text('watch_channel_id'),
    watchResourceId: text('watch_resource_id'),
    watchResourceUri: text('watch_resource_uri'),
    watchVerificationToken: text('watch_verification_token'),
    watchStatus: text('watch_status'),
    watchExpiresAt: timestamp('watch_expires_at', { withTimezone: true }),
    watchLastRenewedAt: timestamp('watch_last_renewed_at', { withTimezone: true }),
    watchLastError: text('watch_last_error'),

    // Error tracking
    lastError: text('last_error'),
    consecutiveErrors: text('consecutive_errors').default('0'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userProviderUnique: unique('calendar_provider_sync_state_user_provider_unique').on(
      table.userId,
      table.provider,
    ),
    nextSyncIdx: index('calendar_provider_sync_state_next_sync_idx').on(table.nextSyncAt),
  }),
);

export const calendarSyncStateRelations = relations(calendarSyncState, ({ one }) => ({
  user: one(user, {
    fields: [calendarSyncState.userId],
    references: [user.id],
  }),
}));

// Types
export type CalendarEvent = InferSelectModel<typeof calendarEvents>;
export type CalendarSyncState = InferSelectModel<typeof calendarSyncState>;
