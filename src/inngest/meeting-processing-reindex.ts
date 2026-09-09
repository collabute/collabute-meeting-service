import { and, eq } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureSessions,
  meetingCaptureTranscriptRevisions,
  transcriptions,
} from '../database';
import type { MeetingProcessingGenerationFence } from './meeting-processing-generation';

export interface CanonicalReindexTranscription {
  id: string;
  meetingId: string;
  fullText: string;
  language: string | null;
  confidence: number | null;
  wordCount: number | null;
  durationSeconds: number | null;
}

export async function findCanonicalReindexTranscription(
  drizzle: DrizzleService,
  input: {
    organizationId: string;
    meetingId: string;
    revisionId: string;
  },
): Promise<CanonicalReindexTranscription | null> {
  const [transcription] = await drizzle.db
    .select({
      id: transcriptions.id,
      meetingId: transcriptions.meetingId,
      fullText: transcriptions.fullText,
      language: transcriptions.language,
      confidence: transcriptions.confidence,
      wordCount: transcriptions.wordCount,
      durationSeconds: transcriptions.durationSeconds,
    })
    .from(meetingCaptureTranscriptRevisions)
    .innerJoin(
      meetingCaptureSessions,
      and(
        eq(meetingCaptureSessions.id, meetingCaptureTranscriptRevisions.sessionId),
        eq(
          meetingCaptureSessions.organizationId,
          meetingCaptureTranscriptRevisions.organizationId,
        ),
      ),
    )
    .innerJoin(
      transcriptions,
      and(
        eq(
          transcriptions.captureTranscriptRevisionId,
          meetingCaptureTranscriptRevisions.id,
        ),
        eq(transcriptions.captureSessionId, meetingCaptureSessions.id),
        eq(transcriptions.organizationId, input.organizationId),
        eq(transcriptions.meetingId, input.meetingId),
        eq(transcriptions.source, 'RECALL_CANONICAL'),
        eq(transcriptions.captureRevisionLinkState, 'CURRENT_CANONICAL'),
        eq(transcriptions.isCanonical, true),
      ),
    )
    .where(
      and(
        eq(meetingCaptureTranscriptRevisions.id, input.revisionId),
        eq(meetingCaptureTranscriptRevisions.organizationId, input.organizationId),
        eq(meetingCaptureTranscriptRevisions.status, 'CANONICAL'),
        eq(meetingCaptureSessions.organizationId, input.organizationId),
        eq(meetingCaptureSessions.meetingId, input.meetingId),
      ),
    )
    .limit(1);
  return transcription ?? null;
}

export async function resolveMeetingProcessingTranscription(
  drizzle: DrizzleService,
  processor: {
    processMeeting(
      meetingId: string,
      organizationId: string,
      fence: MeetingProcessingGenerationFence,
    ): Promise<CanonicalReindexTranscription>;
  },
  input: MeetingProcessingGenerationFence & {
    reindexRevisionId?: string;
  },
): Promise<CanonicalReindexTranscription | null> {
  if (input.reindexRevisionId) {
    return findCanonicalReindexTranscription(drizzle, {
      organizationId: input.organizationId,
      meetingId: input.meetingId,
      revisionId: input.reindexRevisionId,
    });
  }
  return processor.processMeeting(input.meetingId, input.organizationId, input);
}
