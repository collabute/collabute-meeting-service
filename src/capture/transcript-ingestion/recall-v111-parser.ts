import {
  calendarExactMatchEvidence,
  captureSegmentLineageKey,
  deterministicUnknownParticipant,
  normalizeNullableEmail,
  normalizeRecallParticipantV111,
  normalizeRecallUtteranceV111,
  normalizedEmailHmacSha256,
  transcriptContentSha256,
} from '../../database/schema/meeting-capture-attribution.contracts';
import type {
  ParsedCaptureParticipant,
  ParsedCaptureSegment,
  ParsedRecallFinalTranscript,
  RecallTranscriptParseContext,
  RecallV111FinalTranscript,
} from './transcript-ingestion.types';

const DEFAULT_MAX_PARTICIPANTS = 10_000;
const DEFAULT_MAX_UTTERANCES = 50_000;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 100_000_000;
const PROVIDER_ID_MAX = 512;

export interface RecallArtifactIdentity {
  providerTranscriptId: string;
  providerRecordingId: string;
  providerRevision?: number;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function strictKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error(`${label} contains unsupported fields`);
  }
}

function boundedId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    !value ||
    value.length > PROVIDER_ID_MAX
  ) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function positiveRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error('Recall transcript revision is invalid');
  }
  return Number(value);
}

function optionalLanguage(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    value.length > 35 ||
    /\p{Cc}/u.test(value)
  ) {
    throw new Error('Recall transcript language is invalid');
  }
  return value;
}

function normalizedProviderEmail(value: unknown): string | null {
  try {
    return normalizeNullableEmail(value);
  } catch {
    // A provider's malformed optional email must never become inferred identity.
    return null;
  }
}

function artifactParticipantId(value: unknown): string {
  if (typeof value === 'string') return boundedId(value, 'Recall artifact participant id');
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error('Recall artifact participant id is invalid');
  }
  return String(value);
}

function artifactTimestamp(
  value: unknown,
  label: string,
): { relativeSeconds: number; epochMs: number } {
  const timestamp = object(value, label);
  strictKeys(timestamp, ['relative', 'absolute'], label);
  const epochMs =
    typeof timestamp.absolute === 'string' ? Date.parse(timestamp.absolute) : Number.NaN;
  if (
    typeof timestamp.relative !== 'number' ||
    !Number.isFinite(timestamp.relative) ||
    timestamp.relative < 0 ||
    !Number.isFinite(epochMs)
  ) {
    throw new Error(`${label} is invalid`);
  }
  return { relativeSeconds: timestamp.relative, epochMs };
}

interface NormalizedCompletedArtifact {
  value: RecallV111FinalTranscript | unknown;
  absoluteTimes: Map<string, { startEpochMs: number; endEpochMs: number }>;
}

/**
 * Recall's completed transcript download is an array of participant-word
 * tracks, whereas the webhook/API contract uses the v1.11 object surface.
 * Convert only that documented final-artifact envelope to the parser's
 * strict canonical input; every nested field is still allowlisted and
 * validated before identity, text, or timing reaches persistence.
 */
function normalizeCompletedArtifact(
  value: unknown,
  identity: RecallArtifactIdentity | undefined,
): NormalizedCompletedArtifact {
  const absoluteTimes = new Map<string, { startEpochMs: number; endEpochMs: number }>();
  if (!Array.isArray(value)) return { value, absoluteTimes };
  if (!identity) throw new Error('Recall completed transcript identity is required');
  const providerTranscriptId = boundedId(identity.providerTranscriptId, 'Recall transcript id');
  const providerRecordingId = boundedId(identity.providerRecordingId, 'Recall recording id');
  const participants = new Map<string, Record<string, unknown>>();
  const utterances: Record<string, unknown>[] = [];
  const languages = new Set<string>();
  for (const track of value) {
    const entry = object(track, 'Recall completed transcript track');
    strictKeys(
      entry,
      ['participant', 'words', 'language_code'],
      'Recall completed transcript track',
    );
    const participant = object(entry.participant, 'Recall completed transcript participant');
    strictKeys(
      participant,
      ['id', 'name', 'is_host', 'extra_data', 'platform', 'email'],
      'Recall completed transcript participant',
    );
    // Presentation-audio tracks are not tied to a Meet participant, so Recall
    // legitimately emits a null platform. The capture session already owns the
    // trusted platform context used below; keep rejecting malformed non-null
    // provider values without discarding these provider-generated tracks.
    if (
      participant.platform !== undefined &&
      participant.platform !== null &&
      (typeof participant.platform !== 'string' || !participant.platform.trim())
    ) {
      throw new Error('Recall completed transcript participant platform is invalid');
    }
    const participantId = artifactParticipantId(participant.id);
    const canonicalParticipant = {
      id: participantId,
      name: participant.name,
      is_host: participant.is_host,
      // Completed-artifact tracks carry provider-specific nested blobs (for
      // example `google_meet`) here. They are neither required for speaker
      // attribution nor safe to persist under the narrow transcript contract.
      extra_data: null,
      email: participant.email,
    };
    const existing = participants.get(participantId);
    if (existing && JSON.stringify(existing) !== JSON.stringify(canonicalParticipant)) {
      throw new Error('Recall completed transcript participant identity conflicts');
    }
    participants.set(participantId, canonicalParticipant);
    if (!Array.isArray(entry.words)) {
      throw new Error('Recall completed transcript words are invalid');
    }
    const trackLanguage = optionalLanguage(entry.language_code);
    if (!trackLanguage) {
      throw new Error('Recall completed transcript language is invalid');
    }
    languages.add(trackLanguage);
    for (const word of entry.words) {
      const rawWord = object(word, 'Recall completed transcript word');
      strictKeys(
        rawWord,
        ['text', 'start_timestamp', 'end_timestamp'],
        'Recall completed transcript word',
      );
      const start = artifactTimestamp(
        rawWord.start_timestamp,
        'Recall completed transcript word start timestamp',
      );
      const end = artifactTimestamp(
        rawWord.end_timestamp,
        'Recall completed transcript word end timestamp',
      );
      if (end.relativeSeconds < start.relativeSeconds || end.epochMs < start.epochMs) {
        throw new Error('Recall completed transcript word timing is invalid');
      }
      const ordinal = utterances.length;
      const providerUtteranceId = `${providerTranscriptId}:word:${ordinal}`;
      absoluteTimes.set(providerUtteranceId, {
        startEpochMs: start.epochMs,
        endEpochMs: end.epochMs,
      });
      utterances.push({
        id: providerUtteranceId,
        participant_id: participantId,
        speaker_cluster: null,
        text: rawWord.text,
        start_timestamp: start.relativeSeconds,
        end_timestamp: end.relativeSeconds,
        source_ordinal: ordinal,
        is_final: true,
      });
    }
  }
  return {
    value: {
      id: providerTranscriptId,
      recording_id: providerRecordingId,
      revision: identity.providerRevision ?? 1,
      participants: [...participants.values()],
      utterances,
      language: languages.size === 1 ? languages.values().next().value : 'multi',
    },
    absoluteTimes,
  };
}

function mapParticipant(
  raw: unknown,
  context: RecallTranscriptParseContext,
): ParsedCaptureParticipant {
  const rawObject = object(raw, 'Recall participant');
  strictKeys(rawObject, ['id', 'name', 'is_host', 'extra_data', 'email'], 'Recall participant');
  const normalized = normalizeRecallParticipantV111(
    { ...rawObject, email: normalizedProviderEmail(rawObject.email) },
    context.platform,
  );
  const emailHmac = normalized.email
    ? normalizedEmailHmacSha256(normalized.email, context.organizationId, context.emailHmacSecret)
    : null;
  const match = emailHmac
    ? calendarExactMatchEvidence(emailHmac, context.calendarCandidates ?? [])
    : null;
  return {
    providerParticipantId: normalized.providerParticipantId,
    displayName: normalized.displayName,
    platform: normalized.platform,
    isHost: normalized.isHost,
    extraData: normalized.extraData,
    normalizedEmail: normalized.email,
    normalizedEmailHmacSha256: emailHmac,
    emailSource: match ? 'CALENDAR_EXACT' : normalized.email ? 'RECALL_IDENTIFICATION' : 'NONE',
    emailConfidence: match ? 1 : normalized.email ? 1 : null,
    emailMatchEvidenceSha256: match?.evidenceSha256 ?? null,
    matchedUserId: match?.candidate.userId ?? null,
    matchedMembershipId: match?.candidate.membershipId ?? null,
    isUnknown: false,
  };
}

function unknownParticipant(
  context: RecallTranscriptParseContext,
  providerRecordingId: string,
  speakerCluster: string,
): ParsedCaptureParticipant {
  const identity = deterministicUnknownParticipant({
    organizationId: context.organizationId,
    provider: 'recall',
    providerRecordingId,
    speakerCluster,
  });
  return {
    providerParticipantId: identity.providerParticipantId,
    displayName: identity.displayName,
    platform: context.platform,
    isHost: null,
    extraData: null,
    normalizedEmail: null,
    normalizedEmailHmacSha256: null,
    emailSource: 'NONE',
    emailConfidence: null,
    emailMatchEvidenceSha256: null,
    matchedUserId: null,
    matchedMembershipId: null,
    isUnknown: true,
  };
}

/**
 * Parses final Recall v1.11 data without carrying the raw provider payload or
 * guessing identity from a name. A missing/unrecognized participant becomes a
 * deterministic recording-scoped UNKNOWN participant.
 */
export function parseRecallV111FinalTranscript(
  value: RecallV111FinalTranscript | unknown,
  context: RecallTranscriptParseContext,
  artifactIdentity?: RecallArtifactIdentity,
): ParsedRecallFinalTranscript {
  if (
    !context.organizationId ||
    context.organizationId.length > 200 ||
    context.emailHmacSecret.length < 32
  ) {
    throw new Error('Recall transcript parse context is invalid');
  }
  if (
    (context.calendarCandidates ?? []).some(
      (candidate) => candidate.organizationId !== context.organizationId,
    )
  ) {
    throw new Error('Recall calendar candidates must belong to the capture organization');
  }
  const normalizedArtifact = normalizeCompletedArtifact(value, artifactIdentity);
  const root = object(normalizedArtifact.value, 'Recall final transcript');
  strictKeys(
    root,
    ['id', 'recording_id', 'revision', 'participants', 'utterances', 'language'],
    'Recall final transcript',
  );
  if (!Array.isArray(root.participants) || !Array.isArray(root.utterances)) {
    throw new Error('Recall final transcript participants and utterances are required');
  }
  const maxParticipants = context.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS;
  const maxUtterances = context.maxUtterances ?? DEFAULT_MAX_UTTERANCES;
  const maxTranscriptBytes = context.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES;
  if (
    !Number.isSafeInteger(maxParticipants) ||
    maxParticipants < 1 ||
    !Number.isSafeInteger(maxUtterances) ||
    maxUtterances < 1 ||
    !Number.isSafeInteger(maxTranscriptBytes) ||
    maxTranscriptBytes < 1 ||
    root.participants.length > maxParticipants ||
    root.utterances.length > maxUtterances
  ) {
    throw new Error('Recall final transcript exceeds parser limits');
  }
  const providerTranscriptId = boundedId(root.id, 'Recall transcript id');
  const providerRecordingId = boundedId(root.recording_id, 'Recall recording id');
  const providerRevision = positiveRevision(root.revision);
  const participants = new Map<string, ParsedCaptureParticipant>();
  for (const participant of root.participants) {
    const parsed = mapParticipant(participant, context);
    if (participants.has(parsed.providerParticipantId)) {
      throw new Error('Recall recording contains duplicate participant ids');
    }
    participants.set(parsed.providerParticipantId, parsed);
  }

  const segments: ParsedCaptureSegment[] = [];
  const sourceOrdinals = new Set<number>();
  const utteranceIds = new Set<string>();
  let transcriptBytes = 0;
  for (const rawUtterance of root.utterances) {
    const utterance = normalizeRecallUtteranceV111(rawUtterance);
    if (!utterance.isFinal)
      throw new Error('Recall final transcript contains a non-final utterance');
    if (
      utteranceIds.has(utterance.providerUtteranceId) ||
      sourceOrdinals.has(utterance.sourceOrdinal)
    ) {
      throw new Error('Recall transcript has replayed utterance identity');
    }
    utteranceIds.add(utterance.providerUtteranceId);
    sourceOrdinals.add(utterance.sourceOrdinal);
    transcriptBytes += Buffer.byteLength(utterance.text, 'utf8');
    if (segments.length > 0) transcriptBytes += 1; // Canonical newline separator.
    if (transcriptBytes > maxTranscriptBytes) {
      throw new Error('Recall final transcript exceeds parser limits');
    }
    let participant = utterance.providerParticipantId
      ? participants.get(utterance.providerParticipantId)
      : undefined;
    if (!participant) {
      const cluster = utterance.speakerCluster ?? `utterance:${utterance.providerUtteranceId}`;
      const unknown = unknownParticipant(context, providerRecordingId, cluster);
      participant = participants.get(unknown.providerParticipantId) ?? unknown;
      participants.set(participant.providerParticipantId, participant);
    }
    const providerSource = participant.isUnknown
      ? 'UNKNOWN'
      : utterance.providerParticipantId
        ? 'PROVIDER_PARTICIPANT_ID'
        : 'SPEAKER_CLUSTER';
    const effectiveSource =
      participant.emailSource === 'CALENDAR_EXACT' ? 'CALENDAR_EXACT' : providerSource;
    const absoluteTime = normalizedArtifact.absoluteTimes.get(utterance.providerUtteranceId);
    segments.push({
      providerUtteranceId: utterance.providerUtteranceId,
      providerParticipantId: participant.providerParticipantId,
      effectiveParticipantId: participant.providerParticipantId,
      speakerCluster: utterance.speakerCluster,
      text: utterance.text,
      startSeconds: utterance.startSeconds,
      endSeconds: utterance.endSeconds,
      ...(absoluteTime ?? {}),
      sourceOrdinal: utterance.sourceOrdinal,
      isFinal: true,
      providerAttributionSource: providerSource,
      providerAttributionConfidence: participant.isUnknown ? 0 : 1,
      effectiveAttributionSource: effectiveSource,
      effectiveAttributionConfidence:
        effectiveSource === 'CALENDAR_EXACT' ? 1 : participant.isUnknown ? 0 : 1,
      attributionVersion: 1,
      lineageKeySha256: captureSegmentLineageKey({
        providerRecordingId,
        providerTranscriptId,
        providerUtteranceId: utterance.providerUtteranceId,
        sourceOrdinal: utterance.sourceOrdinal,
      }),
    });
  }
  const orderedSegments = segments.sort((left, right) => left.sourceOrdinal - right.sourceOrdinal);
  const fullText = orderedSegments.map((segment) => segment.text).join('\n');
  return {
    provider: 'recall',
    providerTranscriptId,
    providerRecordingId,
    providerRevision,
    language: optionalLanguage(root.language),
    participants: [...participants.values()],
    segments: orderedSegments,
    fullText,
    contentSha256: transcriptContentSha256(fullText),
  };
}
