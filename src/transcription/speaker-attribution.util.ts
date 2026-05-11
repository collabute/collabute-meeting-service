import type { SpeakerLabel } from './transcription.types';

export interface SpeakerAttributionParticipant {
  matchedUserId: string | null;
}

export interface SpeakerAttributionContext {
  createdBy: string | null;
  participants: SpeakerAttributionParticipant[];
}

export function resolveSpeakerUserId(
  speaker: SpeakerLabel,
  context: SpeakerAttributionContext,
): string | undefined {
  if (speaker === 'me') {
    return context.createdBy ?? undefined;
  }

  if (!speaker.startsWith('them-')) {
    return undefined;
  }

  const counterpartIds = context.participants
    .map((participant) => participant.matchedUserId)
    .filter((userId): userId is string => Boolean(userId) && userId !== context.createdBy);

  if (counterpartIds.length !== 1) {
    return undefined;
  }

  return counterpartIds[0];
}

export function buildSpeakerUserMapping(
  segments: Array<{ speakerLabel: string | null; speakerId: string | null }>,
): Array<{ speakerLabel: string; userId: string }> {
  const mapping = new Map<string, string>();

  for (const segment of segments) {
    if (!segment.speakerLabel || !segment.speakerId) {
      continue;
    }

    if (!mapping.has(segment.speakerLabel)) {
      mapping.set(segment.speakerLabel, segment.speakerId);
    }
  }

  return Array.from(mapping.entries()).map(([speakerLabel, userId]) => ({
    speakerLabel,
    userId,
  }));
}
