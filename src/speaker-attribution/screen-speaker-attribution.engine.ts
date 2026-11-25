import type { SpeakerObservationEvent } from './screen-speaker-attribution.schemas';

/** An ACTIVE_SPEAKERS state lasts until the next one, but no longer than this (heartbeat is 2 s). */
export const ACTIVE_SPEAKER_HOLD_MS = 5_000;
/** Screen-behind-audio lags searched, in ms: observedAt = audio time + lag. */
export const LAG_SEARCH_RANGE_MS = 1_500;
export const LAG_SEARCH_STEP_MS = 100;
/** Lags scoring within this share of the best one count as tied; the median of them wins. */
export const LAG_TIE_TOLERANCE = 0.02;
/** Remote segments needed before the lag is estimated; until then it is 0. */
export const MIN_SEGMENTS_FOR_LAG = 20;
/** A voice binds to a name with at least this much evidence over the meeting... */
export const BIND_MIN_EVIDENCE_MS = 3_000;
/** ...that is at least this share of all its evidence... */
export const BIND_MIN_SHARE = 0.65;
/** ...and at least this many times the runner-up's. */
export const BIND_MIN_LEAD_RATIO = 2;
/** One segment takes another name when that name covers this share of it... */
export const OVERRIDE_MIN_SHARE = 0.8;
/** ...and at least this long. */
export const OVERRIDE_MIN_EVIDENCE_MS = 1_200;

export interface VoiceSegment {
  speaker: string;
  startMs: number;
  endMs: number;
}

export interface ActiveSpeakerInterval {
  startMs: number;
  endMs: number;
  /** Name keys (see speakerNameKey) shown as speaking. */
  names: string[];
  /** Evidence per name per ms: the detector's confidence split between the names shown. */
  weight: number;
}

/** A segment's speaker as a name key, and whether it came from the segment rather than the voice. */
export interface SegmentSpeaker {
  key: string;
  override: boolean;
}

export interface ScreenAttribution {
  lagMs: number;
  /** Voice label -> name key. */
  bindingKeys: Record<string, string>;
  /** Voice label -> name as most often spelled on screen. */
  bindings: Record<string, string>;
  intervals: ActiveSpeakerInterval[];
  spellings: Map<string, string>;
}

/** Spellings that differ only in case, spacing or punctuation ("Sara K." / "sara k") share a key. */
export function speakerNameKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\p{P}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase();
}

/** Name key -> its most frequent spelling across the observations (earliest wins a tie). */
export function preferredSpellings(observations: SpeakerObservationEvent[]): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const event of observations) {
    for (const raw of event.names) {
      const key = speakerNameKey(raw);
      if (!key) continue;
      const spellings = counts.get(key) ?? new Map<string, number>();
      counts.set(key, spellings);
      const spelling = raw.trim();
      spellings.set(spelling, (spellings.get(spelling) ?? 0) + 1);
    }
  }
  const preferred = new Map<string, string>();
  for (const [key, spellings] of counts) {
    let best: [string, number] | null = null;
    for (const entry of spellings) if (!best || entry[1] > best[1]) best = entry;
    preferred.set(key, best![0]);
  }
  return preferred;
}

export function selfSpeakerNames(observations: SpeakerObservationEvent[]): string[] {
  const names = new Set<string>();
  for (const event of observations) {
    if (event.type === 'PARTICIPANTS' && event.selfName) names.add(event.selfName);
  }
  return [...names];
}

export function buildActiveSpeakerIntervals(
  observations: SpeakerObservationEvent[],
  excludedNames: Array<string | null | undefined>,
): ActiveSpeakerInterval[] {
  const excluded = new Set(
    excludedNames.filter((name): name is string => Boolean(name)).map(speakerNameKey),
  );
  const active = observations
    .filter((event) => event.type === 'ACTIVE_SPEAKERS')
    .sort((left, right) => left.observedAt - right.observedAt);
  const intervals: ActiveSpeakerInterval[] = [];
  for (let index = 0; index < active.length; index += 1) {
    const event = active[index]!;
    const endMs = Math.min(
      active[index + 1]?.observedAt ?? Number.POSITIVE_INFINITY,
      event.observedAt + ACTIVE_SPEAKER_HOLD_MS,
    );
    const keys = new Set(
      event.names.map(speakerNameKey).filter((key) => key && !excluded.has(key)),
    );
    if (keys.size === 0 || event.confidence <= 0 || endMs <= event.observedAt) continue;
    intervals.push({
      startMs: event.observedAt,
      endMs,
      names: [...keys],
      weight: event.confidence / keys.size,
    });
  }
  return intervals;
}

export function segmentEvidence(
  intervals: ActiveSpeakerInterval[],
  segment: VoiceSegment,
  lagMs: number,
): Map<string, number> {
  const from = segment.startMs + lagMs;
  const to = segment.endMs + lagMs;
  const evidence = new Map<string, number>();
  let low = 0;
  let high = intervals.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (intervals[middle]!.endMs <= from) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < intervals.length; index += 1) {
    const interval = intervals[index]!;
    if (interval.startMs >= to) break;
    const overlap = Math.min(to, interval.endMs) - Math.max(from, interval.startMs);
    if (overlap <= 0) continue;
    for (const name of interval.names) {
      evidence.set(name, (evidence.get(name) ?? 0) + overlap * interval.weight);
    }
  }
  return evidence;
}

function voiceEvidence(
  intervals: ActiveSpeakerInterval[],
  segments: VoiceSegment[],
  lagMs: number,
): Map<string, Map<string, number>> {
  const byVoice = new Map<string, Map<string, number>>();
  for (const segment of segments) {
    const voice = byVoice.get(segment.speaker) ?? new Map<string, number>();
    byVoice.set(segment.speaker, voice);
    for (const [name, ms] of segmentEvidence(intervals, segment, lagMs)) {
      voice.set(name, (voice.get(name) ?? 0) + ms);
    }
  }
  return byVoice;
}

function ranked(evidence: Map<string, number>): Array<[string, number]> {
  return [...evidence.entries()].sort((left, right) => right[1] - left[1]);
}

/** The constant screen lag that best separates voices by name, or null with too few segments. */
export function estimateScreenLag(
  intervals: ActiveSpeakerInterval[],
  segments: VoiceSegment[],
): number | null {
  if (segments.length < MIN_SEGMENTS_FOR_LAG || intervals.length === 0) return null;
  const scores: Array<{ lagMs: number; score: number }> = [];
  for (
    let lagMs = -LAG_SEARCH_RANGE_MS;
    lagMs <= LAG_SEARCH_RANGE_MS;
    lagMs += LAG_SEARCH_STEP_MS
  ) {
    let score = 0;
    for (const evidence of voiceEvidence(intervals, segments, lagMs).values()) {
      const [top] = ranked(evidence);
      if (!top) continue;
      const total = [...evidence.values()].reduce((sum, ms) => sum + ms, 0);
      score += 2 * top[1] - total;
    }
    scores.push({ lagMs, score });
  }
  const best = Math.max(...scores.map((entry) => entry.score));
  if (best <= 0) return null;
  const tied = scores.filter((entry) => entry.score >= best * (1 - LAG_TIE_TOLERANCE));
  return tied[Math.floor((tied.length - 1) / 2)]!.lagMs;
}

/**
 * Binds each voice to the name key with clear evidence over the whole meeting.
 * A voice keeps its earlier binding until another name clearly wins.
 */
export function bindVoices(
  intervals: ActiveSpeakerInterval[],
  segments: VoiceSegment[],
  lagMs: number,
  previous: Record<string, string>,
): Record<string, string> {
  const bindings: Record<string, string> = { ...previous };
  for (const [voice, evidence] of voiceEvidence(intervals, segments, lagMs)) {
    const [winner, runnerUp] = ranked(evidence);
    if (!winner) continue;
    const total = [...evidence.values()].reduce((sum, ms) => sum + ms, 0);
    if (
      winner[1] >= BIND_MIN_EVIDENCE_MS &&
      winner[1] >= BIND_MIN_SHARE * total &&
      winner[1] >= BIND_MIN_LEAD_RATIO * (runnerUp?.[1] ?? 0)
    ) {
      bindings[voice] = winner[0];
    }
  }
  return bindings;
}

/** The voice's bound name key, unless this segment alone clearly shows someone else. */
export function resolveSegmentSpeaker(
  intervals: ActiveSpeakerInterval[],
  segment: VoiceSegment,
  lagMs: number,
  bindingKeys: Record<string, string>,
): SegmentSpeaker | null {
  const bound = bindingKeys[segment.speaker];
  const [top] = ranked(segmentEvidence(intervals, segment, lagMs));
  if (
    top &&
    top[0] !== bound &&
    top[1] >= OVERRIDE_MIN_EVIDENCE_MS &&
    top[1] >= OVERRIDE_MIN_SHARE * (segment.endMs - segment.startMs)
  ) {
    return { key: top[0], override: true };
  }
  return bound ? { key: bound, override: false } : null;
}

export function attributeScreenSpeakers(input: {
  observations: SpeakerObservationEvent[];
  segments: VoiceSegment[];
  excludedNames: Array<string | null | undefined>;
  /** Voice label -> name, as returned in `bindings` before. */
  previousBindings: Record<string, string>;
}): ScreenAttribution {
  const excludedNames = [...selfSpeakerNames(input.observations), ...input.excludedNames];
  const excluded = new Set(
    excludedNames.filter((name): name is string => Boolean(name)).map(speakerNameKey),
  );
  const intervals = buildActiveSpeakerIntervals(input.observations, excludedNames);
  const lagMs = estimateScreenLag(intervals, input.segments) ?? 0;
  const previous = Object.fromEntries(
    Object.entries(input.previousBindings)
      .map(([voice, name]) => [voice, speakerNameKey(name)] as const)
      .filter(([, key]) => key && !excluded.has(key)),
  );
  const bindingKeys = bindVoices(intervals, input.segments, lagMs, previous);
  const spellings = preferredSpellings(input.observations);
  const bindings = Object.fromEntries(
    Object.entries(bindingKeys).map(([voice, key]) => [
      voice,
      spellings.get(key) ?? input.previousBindings[voice] ?? key,
    ]),
  );
  return { lagMs, bindingKeys, bindings, intervals, spellings };
}
