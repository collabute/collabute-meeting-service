import { z } from 'zod';
import type { MeetingSource, MeetingStatus } from '../database';
import { meetingSourceEnum, meetingStatusEnum } from '../database';
import { sanitizeText } from '../common/utils/sanitize';

const sanitizedStr = (minLen: number, maxLen: number) =>
  z.preprocess(
    (val) => (typeof val === 'string' ? sanitizeText(val) : val),
    z.string().min(minLen).max(maxLen),
  );

export const CreateMeetingSchema = z.object({
  title: sanitizedStr(1, 200).optional(),
  source: z.enum(meetingSourceEnum.enumValues).default('MANUAL'),
  externalId: z.string().optional(),
  meetingUrl: z.string().url().optional(),
  scheduledStart: z.coerce.date().optional(),
  scheduledEnd: z.coerce.date().optional(),
});

export const UpdateMeetingSchema = z.object({
  title: sanitizedStr(1, 200).optional(),
  status: z.enum(meetingStatusEnum.enumValues).optional(),
});

export const AddParticipantSchema = z.object({
  displayName: sanitizedStr(1, 255),
  email: z.string().email().optional(),
});

export const MeetingQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(20),
  status: z.enum(meetingStatusEnum.enumValues).optional(),
});

export const QuickStartMeetingSchema = z.object({
  title: sanitizedStr(1, 200).optional(),
  source: z.enum(meetingSourceEnum.enumValues).default('MANUAL'),
});

export type CreateMeetingInput = z.infer<typeof CreateMeetingSchema>;
export type QuickStartMeetingInput = z.infer<typeof QuickStartMeetingSchema>;
export type UpdateMeetingInput = z.infer<typeof UpdateMeetingSchema>;
export type AddParticipantInput = z.infer<typeof AddParticipantSchema>;
export type MeetingQueryInput = z.infer<typeof MeetingQuerySchema>;

export interface MeetingParticipantPreview {
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  avatarSource: "google" | "fallback";
}

export interface ParticipantResponse {
  id: string;
  displayName: string;
  email: string | null;
  matchedUserId: string | null;
  matchConfidence: number | null;
  joinedAt: Date | null;
  leftAt: Date | null;
  avatarUrl?: string | null;
  avatarSource?: "google" | "fallback";
}

export interface MeetingResponse {
  id: string;
  title: string | null;
  source: MeetingSource;
  status: MeetingStatus;
  externalId: string | null;
  meetingUrl: string | null;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  actualStart: Date | null;
  actualEnd: Date | null;
  createdAt: Date;
  participantCount: number;
  taskCount: number;
  hasTranscription: boolean;
  participantsPreview?: MeetingParticipantPreview[];
}

export interface MeetingTopic {
  id: string;
  name: string;
  description: string;
}

export interface MeetingDetailResponse extends MeetingResponse {
  participants: ParticipantResponse[];
  brief: string | null;
  topics: MeetingTopic[];
}

export interface PaginatedMeetingsResponse {
  meetings: MeetingResponse[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}
