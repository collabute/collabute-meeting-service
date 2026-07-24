type TranscriptionSource = 'RECALL_CANONICAL' | string;

export interface ReconciliationCandidate {
  transcriptionSource: TranscriptionSource;
  speakerLabel: string | null;
  speakerDisplayName: string | null;
  providerAttributionSource: string | null;
}

export function isBrowserReconciliationCandidate(segment: ReconciliationCandidate): boolean {
  if (segment.speakerLabel === 'me' || segment.speakerLabel === 'room') return false;
  if (segment.transcriptionSource === 'RECALL_CANONICAL') {
    return segment.providerAttributionSource === 'UNKNOWN';
  }
  return !segment.speakerDisplayName?.trim();
}

export function segmentEpochRange(
  segment: {
    startTime: number;
    endTime: number;
    providerStartAt: Date | null;
    providerEndAt: Date | null;
  },
  transcriptionSource: TranscriptionSource,
  captureStartedAt: Date | null,
): { startMs: number; endMs: number } | null {
  if (segment.providerStartAt && segment.providerEndAt) {
    return {
      startMs: segment.providerStartAt.getTime(),
      endMs: segment.providerEndAt.getTime(),
    };
  }
  if (transcriptionSource === 'RECALL_CANONICAL') {
    if (!captureStartedAt) return null;
    return {
      startMs: captureStartedAt.getTime() + segment.startTime * 1000,
      endMs: captureStartedAt.getTime() + segment.endTime * 1000,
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

function relativeTimestamp(secondsValue: number): string {
  const seconds = Math.max(0, Math.floor(secondsValue));
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((part) => part.toString().padStart(2, '0'))
    .join(':');
}

export function buildReconciledTranscript(
  source: TranscriptionSource,
  segments: Array<{
    text: string;
    startTime: number;
    speakerLabel: string | null;
    speakerDisplayName: string | null;
  }>,
): string {
  return segments
    .map((segment) => {
      const timestamp =
        source === 'RECALL_CANONICAL'
          ? relativeTimestamp(segment.startTime)
          : new Date(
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
