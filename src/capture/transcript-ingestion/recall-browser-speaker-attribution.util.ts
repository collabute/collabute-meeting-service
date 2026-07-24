export function recallSegmentEpochSeconds(
  segment: {
    startSeconds: number;
    endSeconds: number;
    startEpochMs?: number;
    endEpochMs?: number;
  },
  captureStartedAt: Date,
): { start: number; end: number } {
  if (Number.isFinite(segment.startEpochMs) && Number.isFinite(segment.endEpochMs)) {
    return {
      start: segment.startEpochMs! / 1000,
      end: segment.endEpochMs! / 1000,
    };
  }
  const captureStartSeconds = captureStartedAt.getTime() / 1000;
  return {
    start: captureStartSeconds + segment.startSeconds,
    end: captureStartSeconds + segment.endSeconds,
  };
}

export function resolveRecallSpeakerDisplayName(
  participant: { displayName: string | null; isUnknown: boolean } | undefined,
  browserDisplayName: string | null | undefined,
): string | null {
  if (participant && !participant.isUnknown && participant.displayName?.trim()) {
    return participant.displayName.trim();
  }
  return browserDisplayName?.trim() || null;
}
