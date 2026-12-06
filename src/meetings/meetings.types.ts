import { z } from 'zod';
import type { MeetingSource, MeetingStatus } from '../database';
import { meetingSourceEnum, meetingStatusEnum } from '../database';
import { sanitizeText } from '../common/utils/sanitize';

const sanitizedStr = (minLen: number, maxLen: number) =>
  z.preprocess(
    (val) => (typeof val === 'string' ? sanitizeText(val) : val),
    z.string().min(minLen).max(maxLen),
  );

const optionalSanitizedStr = (maxLen: number) =>
  z.preprocess((val) => {
    if (val == null) return undefined;
    if (typeof val !== 'string') return val;
    const sanitized = sanitizeText(val).trim();
    return sanitized.length > 0 ? sanitized : undefined;
  }, z.string().max(maxLen).optional());

export const QuickStartParticipantSchema = z
  .object({
    displayName: optionalSanitizedStr(255),
    email: z.string().email().optional(),
    isSelf: z.boolean().optional().default(false),
  })
  .refine((value) => Boolean(value.displayName || value.email), {
    message: 'Participant displayName or email is required',
  });

export const CalendarAttendeeDetailSchema = z.object({
  email: z.string().email(),
  displayName: optionalSanitizedStr(255),
  isSelf: z.boolean().optional(),
});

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
});

export const AddParticipantSchema = z.object({
  displayName: sanitizedStr(1, 255),
  email: z.string().email().optional(),
});

/**
 * Largest personal meeting note, in UTF-8 bytes. The gateway caps JSON bodies
 * on /api/meetings/* at 100 kB, so a bigger note could never be saved back.
 */
export const MEETING_USER_NOTE_MAX_BYTES = 90_000;

const isIsoTimestamp = (value: string) => !Number.isNaN(Date.parse(value));

// A user's private meeting notes. Kept verbatim (no sanitizing): only the
// author reads them, and the desktop compares content to its local copy.
export const SaveMeetingUserNoteSchema = z.object({
  content: z
    .string()
    .refine((value) => Buffer.byteLength(value, 'utf8') <= MEETING_USER_NOTE_MAX_BYTES, {
      message: `Notes can be at most ${MEETING_USER_NOTE_MAX_BYTES} bytes (UTF-8)`,
    }),
  // Sent by the desktop for its own merge; the server stores its own clock.
  updatedAt: z.string().max(64).optional(),
  // The updatedAt the client last read. When the stored note is newer, the
  // save is refused with 409 and the current note.
  baseUpdatedAt: z
    .string()
    .max(64)
    .refine(isIsoTimestamp, { message: 'baseUpdatedAt must be an ISO timestamp' })
    .optional(),
});

export const MeetingQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(20),
  status: z.enum(meetingStatusEnum.enumValues).optional(),
  view: z.enum(['full', 'dashboard']).optional(),
});

export const MeetingSearchQuerySchema = z.object({
  q: sanitizedStr(1, 300),
  limit: z.coerce.number().min(1).max(50).default(20),
});

export const QuickStartMeetingSchema = z
  .object({
    title: sanitizedStr(1, 200).optional(),
    source: z.enum(meetingSourceEnum.enumValues).default('MANUAL'),
    externalId: z.string().optional(),
    meetingUrl: z.string().url().nullable().optional(),
    participants: z.array(QuickStartParticipantSchema).max(2).optional(),
    calendarEventId: z.string().optional(),
    calendarAttendees: z.array(z.string().email()).max(10).optional(),
    calendarAttendeeDetails: z.array(CalendarAttendeeDetailSchema).max(10).optional(),
    calendarCounterpartEmail: z.string().email().optional().nullable(),
    twoAttendeeSpeakerAttribution: z.boolean().optional(),
    ownership: z
      .object({
        expectedGeneration: z.number().int().nonnegative(),
        leaseToken: z.string().trim().min(32).max(512),
        scheduledAnchor: z.coerce.date(),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.ownership && !value.meetingUrl) {
      context.addIssue({
        code: 'custom',
        path: ['meetingUrl'],
        message: 'A direct meeting URL is required for ownership-enforced capture',
      });
    }
  });

export const CreateMeetingInternalSharesSchema = z.union([
  z
    .object({
      scope: z.literal('direct'),
      recipientUserIds: z.array(z.string().min(1)).max(50).default([]),
      recipientEmails: z.array(z.string().trim().email()).max(50).default([]),
    })
    .refine((input) => input.recipientUserIds.length + input.recipientEmails.length > 0, {
      message: 'At least one recipient is required',
    }),
  z.object({
    scope: z.literal('organization'),
  }),
]);

export const RevokeMeetingInternalShareSchema = z.union([
  z.object({
    kind: z.literal('direct'),
    shareId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('organization'),
    sharedByUserId: z.string().min(1),
  }),
]);

export type CreateMeetingInput = z.infer<typeof CreateMeetingSchema>;
export type QuickStartMeetingInput = z.infer<typeof QuickStartMeetingSchema>;
export type UpdateMeetingInput = z.infer<typeof UpdateMeetingSchema>;
export type AddParticipantInput = z.infer<typeof AddParticipantSchema>;
export type MeetingQueryInput = z.infer<typeof MeetingQuerySchema>;
export type SaveMeetingUserNoteInput = z.infer<typeof SaveMeetingUserNoteSchema>;
export type MeetingSearchQueryInput = z.infer<typeof MeetingSearchQuerySchema>;
export type CreateMeetingInternalSharesInput = z.infer<typeof CreateMeetingInternalSharesSchema>;
export type RevokeMeetingInternalShareInput = z.infer<typeof RevokeMeetingInternalShareSchema>;

export type MeetingParticipantAvatarSource = 'google' | 'profile' | 'fallback';

export interface MeetingParticipantPreview {
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  avatarSource: MeetingParticipantAvatarSource;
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
  avatarSource?: MeetingParticipantAvatarSource;
}

export interface MeetingUserSummary {
  userId: string;
  name: string | null;
  email: string | null;
  image?: string | null;
}

export type MeetingViewerAccessKind = 'participant' | 'shared_direct' | 'shared_org';

export interface MeetingViewerAccess {
  kind: MeetingViewerAccessKind;
  sharedBy: MeetingUserSummary | null;
  canShare: boolean;
  canRegenerateSummary: boolean;
  canDelete: boolean;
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
  mode: 'STANDARD' | 'MEETING_ROOM';
  participantsPreview?: MeetingParticipantPreview[];
  viewerAccess: MeetingViewerAccess;
  ownership?: {
    ownershipId: string;
    generation: number;
    leaseExpiresAt: Date;
    heartbeatIntervalMs: number;
  };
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
  // Cached public share link (null until the meeting is processed and a token is generated).
  shareUrl: string | null;
}

export interface MeetingSearchMetadata {
  snippet: string;
  matchType: 'title' | 'summary' | 'transcript' | 'semantic';
  score: number;
  startTime?: number | null;
  endTime?: number | null;
  speakerLabel?: string | null;
  primarySegmentId?: string | null;
  segmentIds?: string[] | null;
  extractedItemType?: 'decision' | 'action' | null;
  extractedItemId?: string | null;
  highlightText?: string | null;
}

export interface MeetingSearchResult extends MeetingResponse {
  search: MeetingSearchMetadata;
}

export interface MeetingSearchResponse {
  query: string;
  meetings: MeetingSearchResult[];
  total: number;
}

export interface MeetingInternalDirectShareEntry {
  id: string;
  scope: 'direct';
  recipient: MeetingUserSummary;
  sharedBy: MeetingUserSummary;
  createdAt: string;
  canRevoke: boolean;
}

export interface MeetingInternalOrganizationShareEntry {
  id: string;
  scope: 'organization';
  sharedBy: MeetingUserSummary;
  createdAt: string;
  recipientCount: number;
  canRevoke: boolean;
}

export type MeetingInternalShareEntry =
  | MeetingInternalDirectShareEntry
  | MeetingInternalOrganizationShareEntry;

export interface CreateMeetingInternalShareResult {
  created: number;
  skipped: number;
  shares: MeetingInternalShareEntry[];
}

export interface PaginatedMeetingsResponse {
  meetings: MeetingResponse[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface DashboardMeetingResponse {
  id: string;
  title: string | null;
  status: MeetingStatus;
  mode: 'STANDARD' | 'MEETING_ROOM';
  scheduledStart: Date | null;
  actualStart: Date | null;
  actualEnd: Date | null;
  participantCount: number;
  taskCount: number;
  hasTranscription: boolean;
}

export interface DashboardMeetingDetailResponse extends DashboardMeetingResponse {
  participants: string[];
  brief: string | null;
  topics: MeetingTopic[];
}

export interface PaginatedDashboardMeetingsResponse {
  meetings: DashboardMeetingResponse[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}
