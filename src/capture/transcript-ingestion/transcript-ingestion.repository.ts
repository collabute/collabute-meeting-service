import {
  buildParticipantIdentityCorrectionTransaction,
  buildSegmentAttributionCorrectionTransaction,
  transcriptContentSha256,
  type EffectiveAttribution,
  type ParticipantIdentityContract,
} from '../../database/schema/meeting-capture-attribution.contracts';
import type {
  ParsedCaptureParticipant,
  ParsedRecallFinalTranscript,
} from './transcript-ingestion.types';

export type TranscriptArtifactClaim =
  | { status: 'claimed'; attempt: number }
  | { status: 'replayed'; revisionId: string }
  | { status: 'dead-lettered'; reason: string };

export interface TranscriptIngestionTransaction {
  claimArtifact(input: {
    organizationId: string;
    sessionId: string;
    artifactId: string;
    workerId: string;
    now: Date;
    leaseMs: number;
  }): Promise<TranscriptArtifactClaim>;
  retryOrDeadLetter(input: {
    organizationId: string;
    artifactId: string;
    expectedAttempt: number;
    errorCode: string;
    retryAt: Date | null;
  }): Promise<void>;
  appendParticipantEvents(input: ParticipantEventWrite): Promise<void>;
  /**
   * Persists a caller-provided PENDING revision id and advances it through
   * DOWNLOADED and PARSED inside this same transaction before returning it.
   */
  insertRevision(
    input: TranscriptRevisionInsert,
  ): Promise<{ revisionId: string; replayed: boolean }>;
  promoteCurrentProjection(
    input: CanonicalProjectionPromotion,
  ): Promise<{ transcriptionId: string }>;
  writeSegmentsAndSearch(input: SegmentAndSearchWrite): Promise<void>;
  reapplyParticipantCorrection(input: ParticipantCorrectionReapply): Promise<void>;
  reapplySegmentCorrection(input: SegmentCorrectionReapply): Promise<void>;
  purgeParticipantPii(input: ParticipantPiiPurge): Promise<void>;
}

/** Actual persistence must use a single DB transaction for one complete ingest. */
export interface TranscriptIngestionRepository {
  transaction<T>(operation: (tx: TranscriptIngestionTransaction) => Promise<T>): Promise<T>;
}

export const TRANSCRIPT_INGESTION_REPOSITORY = Symbol('TRANSCRIPT_INGESTION_REPOSITORY');

export interface ParticipantEventWrite {
  organizationId: string;
  sessionId: string;
  attemptId: string;
  providerRecordingId: string;
  events: readonly {
    id: string;
    participantId: string;
    type: 'JOIN' | 'LEAVE' | 'UPDATE';
    occurredAt: Date;
    sourceOrdinal: number;
    providerRevision: number;
    providerEventId?: string;
    eventFingerprintSha256?: string;
  }[];
}

export interface TranscriptRevisionInsert {
  /** Client-generated durable id; used by every dependent write in this transaction. */
  id: string;
  organizationId: string;
  sessionId: string;
  attemptId: string;
  artifactId: string;
  provider: 'recall';
  providerRecordingId: string;
  providerTranscriptId: string;
  providerRevision: number;
  contentSha256: string;
  utteranceCount: number;
  segmentCount: number;
  wordCount: number;
  downloadedAt: Date;
  parsedAt: Date;
  requestedAt: Date;
}

export type TranscriptRevisionReplayDecision =
  | { kind: 'replay'; revisionId: string }
  | { kind: 'insert' };

/**
 * A provider revision is immutable. The repository still owns the unique-index
 * race, but this prevents callers from treating conflicting replay payloads as
 * harmless retries.
 */
export function assertTranscriptRevisionReplay(input: {
  existing: {
    id: string;
    providerRevision: number;
    contentSha256: string;
    providerTranscriptId: string | null;
  } | null;
  incoming: Pick<
    TranscriptRevisionInsert,
    'providerRevision' | 'contentSha256' | 'providerTranscriptId'
  >;
}): TranscriptRevisionReplayDecision {
  if (
    !Number.isSafeInteger(input.incoming.providerRevision) ||
    input.incoming.providerRevision < 1 ||
    !/^[0-9a-f]{64}$/.test(input.incoming.contentSha256) ||
    !input.incoming.providerTranscriptId.trim()
  ) {
    throw new Error('Transcript revision replay identity is invalid');
  }
  if (!input.existing) return { kind: 'insert' };
  if (input.existing.providerRevision !== input.incoming.providerRevision) {
    throw new Error('Transcript revision provider sequence conflicts with existing revision');
  }
  if (
    input.existing.contentSha256 !== input.incoming.contentSha256 ||
    input.existing.providerTranscriptId !== input.incoming.providerTranscriptId
  ) {
    throw new Error('Transcript revision replay content conflicts with immutable revision');
  }
  return { kind: 'replay', revisionId: input.existing.id };
}

export interface CanonicalProjectionPromotion {
  organizationId: string;
  sessionId: string;
  candidateRevisionId: string;
  canonicalAt: Date;
  projectionId: string;
  meetingId: string;
  fullText: string;
  language: string | null;
  confidence: number | null;
  wordCount: number;
  durationSeconds: number | null;
  modelUsed: string | null;
  provenance: Record<string, unknown>;
  ingestedAt: Date;
  processedAt: Date;
  /** Must be the SHA-256 of fullText and match the candidate revision. */
  contentSha256: string;
}

export interface SegmentAndSearchWrite {
  organizationId: string;
  meetingId: string;
  sessionId: string;
  attemptId: string;
  providerRecordingId: string;
  revisionId: string;
  transcriptionId: string;
  participants: readonly ParsedCaptureParticipant[];
  transcript: ParsedRecallFinalTranscript;
}

export interface TranscriptIngestionWritePlan {
  revision: TranscriptRevisionInsert;
  promotion: CanonicalProjectionPromotion;
  segmentsAndSearch: SegmentAndSearchWrite;
}

/** Builds one internally consistent write plan; repositories execute it atomically. */
export function buildTranscriptIngestionWritePlan(input: {
  organizationId: string;
  meetingId: string;
  sessionId: string;
  attemptId: string;
  artifactId: string;
  /** Client-generated durable DB id for the immutable revision row. */
  revisionId: string;
  projectionId: string;
  transcript: ParsedRecallFinalTranscript;
  requestedAt: Date;
  downloadedAt: Date;
  parsedAt: Date;
  canonicalAt: Date;
  provenance: Record<string, unknown>;
  language?: string | null;
  confidence?: number | null;
  durationSeconds?: number | null;
  modelUsed?: string | null;
}): TranscriptIngestionWritePlan {
  if (
    input.transcript.provider !== 'recall' ||
    !input.transcript.fullText ||
    input.transcript.contentSha256 !== transcriptContentSha256(input.transcript.fullText) ||
    input.downloadedAt < input.requestedAt ||
    input.parsedAt < input.downloadedAt ||
    input.canonicalAt < input.parsedAt
  ) {
    throw new Error('Transcript ingestion write plan is invalid');
  }
  const revision: TranscriptRevisionInsert = {
    id: input.revisionId,
    organizationId: input.organizationId,
    sessionId: input.sessionId,
    attemptId: input.attemptId,
    artifactId: input.artifactId,
    provider: 'recall',
    providerRecordingId: input.transcript.providerRecordingId,
    providerTranscriptId: input.transcript.providerTranscriptId,
    providerRevision: input.transcript.providerRevision,
    contentSha256: input.transcript.contentSha256,
    utteranceCount: input.transcript.segments.length,
    segmentCount: input.transcript.segments.length,
    wordCount: input.transcript.segments.reduce(
      (count, segment) => count + segment.text.trim().split(/\s+/u).filter(Boolean).length,
      0,
    ),
    requestedAt: input.requestedAt,
    downloadedAt: input.downloadedAt,
    parsedAt: input.parsedAt,
  };
  const promotion = buildCanonicalProjectionPromotion({
    organizationId: input.organizationId,
    sessionId: input.sessionId,
    candidateRevisionId: revision.id,
    projectionId: input.projectionId,
    meetingId: input.meetingId,
    fullText: input.transcript.fullText,
    language: input.language ?? input.transcript.language,
    confidence: input.confidence ?? null,
    wordCount: revision.wordCount,
    durationSeconds: input.durationSeconds ?? null,
    modelUsed: input.modelUsed ?? null,
    provenance: input.provenance,
    canonicalAt: input.canonicalAt,
    ingestedAt: input.downloadedAt,
    processedAt: input.canonicalAt,
  });
  return {
    revision,
    promotion,
    segmentsAndSearch: {
      organizationId: input.organizationId,
      meetingId: input.meetingId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      providerRecordingId: input.transcript.providerRecordingId,
      revisionId: revision.id,
      transcriptionId: input.projectionId,
      participants: input.transcript.participants,
      transcript: input.transcript,
    },
  };
}

export interface ParticipantCorrectionReapply {
  participantId: string;
  organizationId: string;
  sessionId: string;
  attemptId: string;
  providerRecordingId: string;
  current: ParticipantIdentityContract;
  correction: Parameters<typeof buildParticipantIdentityCorrectionTransaction>[0]['correction'];
  calendarCandidates: NonNullable<
    Parameters<typeof buildParticipantIdentityCorrectionTransaction>[0]['calendarCandidates']
  >;
  actorUserIdSnapshot: string;
  actorMembershipIdSnapshot: string;
  auditId: string;
}

export interface SegmentCorrectionReapply {
  segmentId: string;
  organizationId: string;
  sessionId: string;
  attemptId: string;
  providerRecordingId: string;
  current: EffectiveAttribution;
  correction: Parameters<typeof buildSegmentAttributionCorrectionTransaction>[0]['correction'];
  actorUserIdSnapshot: string;
  actorMembershipIdSnapshot: string;
  auditId: string;
}

export interface ParticipantPiiPurge {
  organizationId: string;
  participantId: string;
  purgedAt: Date;
  actorUserIdSnapshot: string;
  reason: string;
}

function required(value: string, label: string): string {
  if (!value || value.length > 512) throw new Error(`${label} is invalid`);
  return value;
}

/** Builds the only legal mutable current-projection promotion command. */
export function buildCanonicalProjectionPromotion(
  input: Omit<CanonicalProjectionPromotion, 'contentSha256'>,
): CanonicalProjectionPromotion {
  const fullTextHash = transcriptContentSha256(input.fullText);
  const identifiers = [
    input.organizationId,
    input.sessionId,
    input.candidateRevisionId,
    input.projectionId,
    input.meetingId,
  ];
  identifiers.forEach((value) => required(value, 'Canonical projection identity'));
  if (
    !Number.isSafeInteger(input.wordCount) ||
    input.wordCount < 0 ||
    (input.confidence !== null &&
      (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)) ||
    (input.durationSeconds !== null &&
      (!Number.isFinite(input.durationSeconds) || input.durationSeconds < 0)) ||
    !(input.canonicalAt instanceof Date) ||
    Number.isNaN(input.canonicalAt.getTime()) ||
    !(input.ingestedAt instanceof Date) ||
    !(input.processedAt instanceof Date)
  ) {
    throw new Error('Canonical projection promotion is invalid');
  }
  return { ...input, contentSha256: fullTextHash };
}

/**
 * Mirrors the database promotion guard before a repository issues the
 * transaction. The database remains authoritative under concurrency; this
 * keeps a worker from knowingly attempting replay, late, or content-divergent
 * promotion.
 */
export function assertCanonicalRevisionPromotion(input: {
  candidateProviderRevision: number;
  currentCanonicalProviderRevision: number | null;
  candidateParsedAt: Date;
  currentCanonicalAt: Date | null;
  promotedAt: Date;
  candidateContentSha256: string;
  fullText: string;
}): void {
  const contentSha256 = transcriptContentSha256(input.fullText);
  if (
    !Number.isSafeInteger(input.candidateProviderRevision) ||
    input.candidateProviderRevision < 1 ||
    (input.currentCanonicalProviderRevision !== null &&
      (!Number.isSafeInteger(input.currentCanonicalProviderRevision) ||
        input.candidateProviderRevision <= input.currentCanonicalProviderRevision)) ||
    !(input.candidateParsedAt instanceof Date) ||
    !(input.promotedAt instanceof Date) ||
    Number.isNaN(input.candidateParsedAt.getTime()) ||
    Number.isNaN(input.promotedAt.getTime()) ||
    input.promotedAt < input.candidateParsedAt ||
    (input.currentCanonicalAt !== null &&
      (!(input.currentCanonicalAt instanceof Date) ||
        input.promotedAt < input.currentCanonicalAt)) ||
    !/^[0-9a-f]{64}$/.test(input.candidateContentSha256) ||
    contentSha256 !== input.candidateContentSha256
  ) {
    throw new Error('Canonical revision promotion is stale or invalid');
  }
}

/** Correction builders force CAS and append-only audit payload construction together. */
export function buildParticipantCorrectionReapply(input: ParticipantCorrectionReapply) {
  return buildParticipantIdentityCorrectionTransaction({
    participantId: input.participantId,
    organizationId: input.organizationId,
    captureSessionId: input.sessionId,
    captureAttemptId: input.attemptId,
    providerRecordingId: input.providerRecordingId,
    current: input.current,
    correction: input.correction,
    calendarCandidates: input.calendarCandidates,
    actorUserIdSnapshot: input.actorUserIdSnapshot,
    actorMembershipIdSnapshot: input.actorMembershipIdSnapshot,
    auditId: input.auditId,
  });
}

export function buildSegmentCorrectionReapply(input: SegmentCorrectionReapply) {
  return buildSegmentAttributionCorrectionTransaction({
    segmentId: input.segmentId,
    organizationId: input.organizationId,
    captureSessionId: input.sessionId,
    captureAttemptId: input.attemptId,
    providerRecordingId: input.providerRecordingId,
    current: input.current,
    correction: input.correction,
    actorUserIdSnapshot: input.actorUserIdSnapshot,
    actorMembershipIdSnapshot: input.actorMembershipIdSnapshot,
    auditId: input.auditId,
  });
}
