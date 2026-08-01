import { z } from 'zod';

export const CreateShareLinkSchema = z.object({
  accessMode: z.enum(['public', 'private']).default('public'),
  expiresInDays: z.coerce.number().min(1).max(365).default(30),
});

export type CreateShareLinkInput = z.infer<typeof CreateShareLinkSchema>;

export interface ShareLinkResponse {
  token: string;
  shareUrl: string;
  accessMode: 'public' | 'private';
  expiresAt: string;
}

export interface SharedMeetingTranscriptSegment {
  text: string;
  startTime: number;
  endTime: number;
  speakerLabel?: string;
  speakerId?: string;
  speakerDisplayName?: string;
}

export interface SharedMeetingTranscript {
  meetingId: string;
  fullText: string;
  language: string;
  wordCount: number;
  durationSeconds: number | null;
  segments: SharedMeetingTranscriptSegment[];
}

export interface SharedMeetingContent {
  title: string | null;
  summary: string;
  participants: Array<{ displayName: string; email: string | null }> | null;
  topics: Array<{ id: string; name: string; description: string }> | null;
  meetingDate: string | null;
  duration: string | null;
  qualityScore: string | null;
  accessMode: 'public' | 'private';
  /** Present only for authenticated private shares; public overview links omit tenant metadata. */
  organizationId?: string;
  transcript: SharedMeetingTranscript | null;
}
