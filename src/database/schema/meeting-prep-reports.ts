import { relations, type InferSelectModel } from 'drizzle-orm';
import { index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { organizations, users } from './auth';
import { calendarEvents } from './calendar';
import { createId } from './utils';

export type MeetingPrepMode = 'question' | 'report';
export type MeetingPrepSubjectKind = 'person' | 'company';
export type MeetingPrepAnswerSource = 'desktop' | 'imessage';
export type MeetingPrepDeliveryChannel = 'imessage' | 'slack' | 'teams';

export interface MeetingPrepSubject {
  kind: MeetingPrepSubjectKind;
  label: string;
  domain: string | null;
}

export interface MeetingPrepSource {
  meetingId: string;
  title: string;
}

export const meetingPrepReports = pgTable(
  'meeting_prep_reports',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    calendarEventId: text('calendar_event_id')
      .notNull()
      .references(() => calendarEvents.id, { onDelete: 'cascade' }),
    meetingId: text('meeting_id'),
    mode: text('mode').$type<MeetingPrepMode>().notNull(),
    imessage: text('imessage').notNull(),
    note: text('note').notNull().default(''),
    subjects: jsonb('subjects').$type<MeetingPrepSubject[]>().notNull().default([]),
    answer: text('answer'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answerSource: text('answer_source').$type<MeetingPrepAnswerSource>(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    deliveredVia: text('delivered_via').$type<MeetingPrepDeliveryChannel>(),
    sources: jsonb('sources').$type<MeetingPrepSource[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    calendarEventUnique: uniqueIndex('meeting_prep_reports_calendar_event_uidx').on(
      table.calendarEventId,
    ),
    ownerIdx: index('meeting_prep_reports_org_user_idx').on(table.organizationId, table.userId),
    meetingIdx: index('meeting_prep_reports_meeting_idx').on(table.meetingId),
  }),
);

export const meetingPrepReportsRelations = relations(meetingPrepReports, ({ one }) => ({
  organization: one(organizations, {
    fields: [meetingPrepReports.organizationId],
    references: [organizations.id],
  }),
  user: one(users, {
    fields: [meetingPrepReports.userId],
    references: [users.id],
  }),
  calendarEvent: one(calendarEvents, {
    fields: [meetingPrepReports.calendarEventId],
    references: [calendarEvents.id],
  }),
}));

export type MeetingPrepReportRecord = InferSelectModel<typeof meetingPrepReports>;
