import { pgEnum } from 'drizzle-orm/pg-core';

// Meeting Service owned enums
export const meetingSourceEnum = pgEnum('MeetingSource', [
  'MANUAL',
  'GOOGLE_MEET',
  'ZOOM',
]);

export const meetingStatusEnum = pgEnum('MeetingStatus', [
  'SCHEDULED',
  'IN_PROGRESS',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
]);

export const audioChunkStatusEnum = pgEnum('AudioChunkStatus', [
  'RECEIVED',
  'PROCESSING',
  'TRANSCRIBED',
  'FAILED',
]);

// TypeScript types from enums
export type MeetingSource = (typeof meetingSourceEnum.enumValues)[number];
export type MeetingStatus = (typeof meetingStatusEnum.enumValues)[number];
export type AudioChunkStatus = (typeof audioChunkStatusEnum.enumValues)[number];
