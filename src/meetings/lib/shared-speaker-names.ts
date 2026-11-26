/**
 * Resolves the speaker name shown on a shared meeting transcript.
 *
 * Mirrors the desktop app's `resolveSavedSpeakerLabel` + `formatSpeaker`
 * (collabute-desktop `meeting-transcript-view.tsx` / `speaker-colors.ts`) so a
 * shared page shows the same names as the app instead of raw diarization
 * labels like `me` or `them-0`.
 */

export interface SpeakerNamingParticipant {
  displayName: string | null;
  matchedUserId: string | null;
}

export interface SpeakerNamingContext {
  /** Recorder's first name, used for the `me` label. */
  ownerFirstName: string | null;
  /** Participant display names keyed by their matched user id. */
  participantNamesByUserId: Map<string, string>;
  /** Name for every `them-*` label when the meeting is a 1:1 with one unmatched external participant. */
  externalCounterpartName: string | null;
}

export interface SpeakerNamingSegment {
  speakerLabel?: string | null;
  speakerId?: string | null;
  speakerDisplayName?: string | null;
}

const THEM_LABEL_PREFIX = 'them-';

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function firstName(name: string | null | undefined): string | null {
  return nonEmpty(name)?.split(/\s+/u)[0] ?? null;
}

export function buildSpeakerNamingContext(input: {
  ownerName: string | null | undefined;
  participants: SpeakerNamingParticipant[];
}): SpeakerNamingContext {
  const participantNamesByUserId = new Map<string, string>();
  for (const participant of input.participants) {
    const name = nonEmpty(participant.displayName);
    if (
      participant.matchedUserId &&
      name &&
      !participantNamesByUserId.has(participant.matchedUserId)
    ) {
      participantNamesByUserId.set(participant.matchedUserId, name);
    }
  }

  const unmatched =
    input.participants.length === 2
      ? input.participants.find((participant) => !participant.matchedUserId)
      : undefined;

  return {
    ownerFirstName: firstName(input.ownerName),
    participantNamesByUserId,
    externalCounterpartName: nonEmpty(unmatched?.displayName),
  };
}

/**
 * Returns the display name for a transcript segment, or `undefined` when the
 * segment should keep no display name (e.g. MEETING_ROOM `room` segments, or
 * `me` with no known recorder name).
 */
export function resolveSharedSpeakerName(
  segment: SpeakerNamingSegment,
  context: SpeakerNamingContext,
): string | undefined {
  const existing = nonEmpty(segment.speakerDisplayName);
  if (existing) return existing;

  const participantName = segment.speakerId
    ? context.participantNamesByUserId.get(segment.speakerId)
    : undefined;
  if (participantName) return participantName;

  const label = segment.speakerLabel;
  if (!label || label === 'room') return undefined;

  if (label === 'me') return context.ownerFirstName ?? undefined;

  if (label.startsWith(THEM_LABEL_PREFIX)) {
    if (context.externalCounterpartName) return context.externalCounterpartName;
    const index = Number.parseInt(label.slice(THEM_LABEL_PREFIX.length), 10);
    return Number.isNaN(index) ? 'Speaker' : `Speaker ${index + 1}`;
  }

  return undefined;
}
