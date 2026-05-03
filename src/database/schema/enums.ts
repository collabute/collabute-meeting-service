import { pgEnum } from 'drizzle-orm/pg-core';

// Meeting Service owned enums
export const meetingSourceEnum = pgEnum('MeetingSource', ['MANUAL', 'GOOGLE_MEET', 'ZOOM']);

export const meetingStatusEnum = pgEnum('MeetingStatus', [
  'SCHEDULED',
  'IN_PROGRESS',
  'PROCESSING',
  'TRANSCRIPT_READY',
  'COMPLETED',
  'FAILED',
]);

export const audioChunkStatusEnum = pgEnum('AudioChunkStatus', [
  'RECEIVED',
  'PROCESSING',
  'TRANSCRIBED',
  'FAILED',
]);

export const meetingModeEnum = pgEnum('MeetingMode', ['STANDARD', 'MEETING_ROOM']);

// TypeScript types from enums
export type MeetingSource = (typeof meetingSourceEnum.enumValues)[number];
export type MeetingStatus = (typeof meetingStatusEnum.enumValues)[number];
export type AudioChunkStatus = (typeof audioChunkStatusEnum.enumValues)[number];
export type MeetingMode = (typeof meetingModeEnum.enumValues)[number];
