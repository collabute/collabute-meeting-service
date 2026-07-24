import type { AttributionSource } from '../../database/schema/meeting-capture-attribution.contracts';
import type { RecallV111FinalTranscriptPayload } from '../provider/recall/recall.types';

/** Deliberately narrow Recall v1.11 final-transcript surface. */
export type RecallV111FinalTranscript = RecallV111FinalTranscriptPayload;

export interface CalendarIdentityCandidate {
  organizationId: string;
  userId: string;
  membershipId: string;
  normalizedEmailHmacSha256: string;
}

export interface ParsedCaptureParticipant {
  providerParticipantId: string;
  displayName: string | null;
  platform: 'GOOGLE_MEET' | 'ZOOM';
  isHost: boolean | null;
  extraData: Record<string, string | number | boolean | null> | null;
  /** Internal-only until encrypted by the persistence adapter. */
  normalizedEmail: string | null;
  normalizedEmailHmacSha256: string | null;
  emailSource: 'RECALL_IDENTIFICATION' | 'CALENDAR_EXACT' | 'NONE';
  emailConfidence: number | null;
  emailMatchEvidenceSha256: string | null;
  matchedUserId: string | null;
  matchedMembershipId: string | null;
  isUnknown: boolean;
}

export interface ParsedCaptureSegment {
  providerUtteranceId: string;
  providerParticipantId: string;
  effectiveParticipantId: string;
  speakerCluster: string | null;
  text: string;
  startSeconds: number;
  endSeconds: number;
  /** Exact provider wall-clock timestamps when the completed artifact supplies them. */
  startEpochMs?: number;
  endEpochMs?: number;
  sourceOrdinal: number;
  isFinal: true;
  providerAttributionSource: Exclude<AttributionSource, 'NONE'>;
  providerAttributionConfidence: number;
  effectiveAttributionSource: Exclude<AttributionSource, 'NONE'>;
  effectiveAttributionConfidence: number;
  attributionVersion: 1;
  lineageKeySha256: string;
}

export interface ParsedRecallFinalTranscript {
  provider: 'recall';
  providerTranscriptId: string;
  providerRecordingId: string;
  providerRevision: number;
  language: string | null;
  participants: readonly ParsedCaptureParticipant[];
  segments: readonly ParsedCaptureSegment[];
  /** Hash of canonical text, never a signed URL or raw provider payload. */
  contentSha256: string;
  fullText: string;
}

export interface RecallTranscriptParseContext {
  organizationId: string;
  platform: 'GOOGLE_MEET' | 'ZOOM';
  emailHmacSecret: string;
  calendarCandidates?: readonly CalendarIdentityCandidate[];
  maxParticipants?: number;
  maxUtterances?: number;
  /** UTF-8 limit for canonical transcript text after normalisation. */
  maxTranscriptBytes?: number;
}

export interface CaptureParticipantPublicDto {
  id: string;
  displayName: string | null;
  isUnknown: boolean;
}

export interface CaptureSegmentPublicDto {
  id: string;
  participantId: string;
  text: string;
  startSeconds: number;
  endSeconds: number;
}
