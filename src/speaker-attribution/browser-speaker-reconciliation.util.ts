export interface ReconciliationCandidate {
  speakerLabel: string | null;
  speakerDisplayName: string | null;
}

export function isBrowserReconciliationCandidate(segment: ReconciliationCandidate): boolean {
  if (segment.speakerLabel === 'me' || segment.speakerLabel === 'room') return false;
  return !segment.speakerDisplayName?.trim();
}

export function segmentEpochRange(segment: {
  startTime: number;
  endTime: number;
  providerStartAt: Date | null;
  providerEndAt: Date | null;
}): { startMs: number; endMs: number } {
  if (segment.providerStartAt && segment.providerEndAt) {
    return {
      startMs: segment.providerStartAt.getTime(),
      endMs: segment.providerEndAt.getTime(),
    };
  }
  return {
    startMs: segment.startTime < 1_000_000_000_000 ? segment.startTime * 1000 : segment.startTime,
    endMs: segment.endTime < 1_000_000_000_000 ? segment.endTime * 1000 : segment.endTime,
  };
}

function fallbackSpeakerLabel(value: string | null): string {
  if (value === 'me') return 'You';
  if (value === 'room') return 'Room';
  if (value?.startsWith('them-')) {
    const index = Number.parseInt(value.slice('them-'.length), 10);
    if (Number.isFinite(index)) return `Speaker ${index + 1}`;
  }
  return value?.trim() || 'Unknown';
}

export function buildReconciledTranscript(
  segments: Array<{
    text: string;
    startTime: number;
    speakerLabel: string | null;
    speakerDisplayName: string | null;
  }>,
): string {
  return segments
    .map((segment) => {
      const timestamp = new Date(
        segment.startTime < 1_000_000_000_000 ? segment.startTime * 1000 : segment.startTime,
      )
        .toISOString()
        .slice(11, 19);
      const speaker =
        segment.speakerDisplayName?.trim() || fallbackSpeakerLabel(segment.speakerLabel);
      return `[${timestamp}] ${speaker}: ${segment.text}`;
    })
    .join('\n');
}
