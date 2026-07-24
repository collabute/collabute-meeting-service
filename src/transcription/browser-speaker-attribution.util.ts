export interface BrowserSpeakerTimelineEvent {
  observedAt: number;
  displayName: string | null;
}

const MAX_OPEN_SPEAKER_INTERVAL_MS = 30_000;
const MIN_EVIDENCE_MS = 250;
const MIN_OVERLAP_RATIO = 0.5;
const BINDING_CLOCK_SKEW_MS = 2 * 60 * 1000;

export function browserSpeakerBindingWindow(input: {
  requestedAt?: Date | null;
  startedAt?: Date | null;
  actualStart?: Date | null;
  endedAt?: Date | null;
  actualEnd?: Date | null;
  now: Date;
}): { from: Date; to: Date } {
  const start = input.startedAt ?? input.actualStart ?? input.requestedAt ?? input.now;
  const end = input.endedAt ?? input.actualEnd ?? input.now;
  return {
    from: new Date(start.getTime() - BINDING_CLOCK_SKEW_MS),
    to: new Date(Math.max(start.getTime(), end.getTime()) + BINDING_CLOCK_SKEW_MS),
  };
}

function normalizeSegmentTime(value: number, timeline: BrowserSpeakerTimelineEvent[]): number {
  const timelineUsesEpochMilliseconds = timeline.some(
    (event) => event.observedAt >= 1_000_000_000_000,
  );
  return timelineUsesEpochMilliseconds && value < 1_000_000_000_000 ? value * 1000 : value;
}

export function resolveBrowserSpeakerName(
  timeline: BrowserSpeakerTimelineEvent[],
  rawSegmentStart: number,
  rawSegmentEnd: number,
): string | null {
  if (timeline.length === 0) return null;
  const ordered = [...timeline].sort((left, right) => left.observedAt - right.observedAt);
  const segmentStart = normalizeSegmentTime(rawSegmentStart, ordered);
  const segmentEnd = normalizeSegmentTime(rawSegmentEnd, ordered);
  const duration = segmentEnd - segmentStart;
  if (!Number.isFinite(duration) || duration <= 0) return null;

  const overlapByName = new Map<string, number>();
  for (let index = 0; index < ordered.length; index += 1) {
    const event = ordered[index];
    if (!event?.displayName) continue;
    const nextAt =
      ordered[index + 1]?.observedAt ?? event.observedAt + MAX_OPEN_SPEAKER_INTERVAL_MS;
    const intervalEnd = Math.min(nextAt, event.observedAt + MAX_OPEN_SPEAKER_INTERVAL_MS);
    const overlap = Math.max(
      0,
      Math.min(segmentEnd, intervalEnd) - Math.max(segmentStart, event.observedAt),
    );
    if (overlap > 0) {
      overlapByName.set(event.displayName, (overlapByName.get(event.displayName) ?? 0) + overlap);
    }
  }

  const ranked = [...overlapByName.entries()].sort((left, right) => right[1] - left[1]);
  const winner = ranked[0];
  if (!winner) return null;
  if (ranked[1]?.[1] === winner[1]) return null;
  if (winner[1] < MIN_EVIDENCE_MS || winner[1] / duration < MIN_OVERLAP_RATIO) return null;
  return winner[0];
}
