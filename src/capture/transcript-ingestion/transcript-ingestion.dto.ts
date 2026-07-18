import type {
  CaptureParticipantPublicDto,
  CaptureSegmentPublicDto,
  ParsedCaptureParticipant,
  ParsedCaptureSegment,
} from './transcript-ingestion.types';

/** Public mapping intentionally has no email, HMAC, encryption, or evidence fields. */
export function toCaptureParticipantPublicDto(
  participant: Pick<
    ParsedCaptureParticipant,
    'providerParticipantId' | 'displayName' | 'isUnknown'
  >,
): CaptureParticipantPublicDto {
  return {
    id: participant.providerParticipantId,
    displayName: participant.displayName,
    isUnknown: participant.isUnknown,
  };
}

export function toCaptureSegmentPublicDto(
  segment: Pick<
    ParsedCaptureSegment,
    'providerUtteranceId' | 'effectiveParticipantId' | 'text' | 'startSeconds' | 'endSeconds'
  >,
): CaptureSegmentPublicDto {
  return {
    id: segment.providerUtteranceId,
    participantId: segment.effectiveParticipantId,
    text: segment.text,
    startSeconds: segment.startSeconds,
    endSeconds: segment.endSeconds,
  };
}

export function toCaptureSearchSummary(input: {
  participant: Pick<ParsedCaptureParticipant, 'providerParticipantId' | 'displayName'>;
  text: string;
}): { participantId: string; displayName: string | null; text: string } {
  return {
    participantId: input.participant.providerParticipantId,
    displayName: input.participant.displayName,
    text: input.text,
  };
}
