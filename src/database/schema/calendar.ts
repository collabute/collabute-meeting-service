import { pgTable, text, timestamp, index, unique, boolean, jsonb } from 'drizzle-orm/pg-core';
import { relations, type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';
import { users, organizations } from './auth';

export type CalendarProvider = 'google' | 'outlook';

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

    // Tracks when the pre-meeting briefing DM (Slack/Teams) was sent.
    // Separate from the reminder columns so the WebSocket/inbox reminder and the
    // briefing DM are de-duped independently (one briefing per event per window).
    briefingSentAt: timestamp('briefing_sent_at', {
      withTimezone: true,
    }),

    // Whether user has dismissed/snoozed this event
    isDismissed: boolean('is_dismissed').notNull().default(false),

    // Sync metadata
    syncToken: text('sync_token'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull().defaultNow(),

    // Ownership
    userId: text('user_id').notNull(),
    organizationId: text('organization_id'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // Unique constraint on user + provider event ID
    unique('calendar_events_user_provider_event_unique').on(
      table.userId,
      table.provider,
      table.externalEventId,
    ),
    // Index for querying upcoming events
    index('calendar_events_user_start_time_idx').on(table.userId, table.startTime),
    // Index for reminder queries
    index('calendar_events_start_time_idx').on(table.startTime),
    // Index for organization queries
    index('calendar_events_organization_id_idx').on(table.organizationId),
  ],
);

export const calendarEventsRelations = relations(calendarEvents, ({ one }) => ({
  user: one(users, {
    fields: [calendarEvents.userId],
    references: [users.id],
  }),
  organization: one(organizations, {
    fields: [calendarEvents.organizationId],
    references: [organizations.id],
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
  (table) => [
    unique('calendar_provider_sync_state_user_provider_unique').on(table.userId, table.provider),
    index('calendar_provider_sync_state_next_sync_idx').on(table.nextSyncAt),
  ],
);

export const calendarSyncStateRelations = relations(calendarSyncState, ({ one }) => ({
  user: one(users, {
    fields: [calendarSyncState.userId],
    references: [users.id],
  }),
}));

// Types
export type CalendarEvent = InferSelectModel<typeof calendarEvents>;
export type CalendarSyncState = InferSelectModel<typeof calendarSyncState>;
