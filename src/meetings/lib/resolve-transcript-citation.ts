export interface TranscriptCitationSegment {
  id?: string;
  text: string;
  startTime: number;
  endTime?: number;
}

export interface ResolvedTranscriptCitation {
  sourceSegmentId: string | null;
  sourceStartTime: number;
  sourceEndTime: number;
  highlightText: string;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function scoreSegmentMatch(
  segment: TranscriptCitationSegment,
  quote: string,
  timestampSeconds?: number | null,
): number {
  const normalizedQuote = normalizeText(quote);
  const normalizedSegment = normalizeText(segment.text);
  let score = 0;

  if (normalizedQuote) {
    if (normalizedSegment.includes(normalizedQuote)) {
      score += normalizedQuote.length * 2;
    } else if (normalizedQuote.includes(normalizedSegment)) {
      score += normalizedSegment.length;
    } else {
      const quoteTokens = normalizedQuote.split(' ').filter(Boolean);
      const matchedTokens = quoteTokens.filter((token) =>
        normalizedSegment.includes(token),
      ).length;
      score += matchedTokens * 4;
    }
  }

  if (timestampSeconds != null && Number.isFinite(timestampSeconds)) {
    const segmentEnd = segment.endTime ?? segment.startTime;
    if (
      timestampSeconds >= segment.startTime - 2 &&
      timestampSeconds <= segmentEnd + 2
    ) {
      score += 50;
    } else {
      const midpoint = (segment.startTime + segmentEnd) / 2;
      score += Math.max(0, 20 - Math.abs(midpoint - timestampSeconds));
    }
  }

  return score;
}

export function resolveTranscriptCitation(input: {
  quote?: string | null;
  timestampSeconds?: number | null;
  segments: TranscriptCitationSegment[];
}): ResolvedTranscriptCitation | null {
  if (input.segments.length === 0) return null;

  const ranked = input.segments
    .map((segment, index) => ({
      segment,
      score: scoreSegmentMatch(
        segment,
        input.quote ?? '',
        input.timestampSeconds,
      ),
      index,
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index);

  const best = ranked[0];
  if (!best || best.score <= 0) {
    if (input.timestampSeconds == null || !Number.isFinite(input.timestampSeconds)) {
      return null;
    }

    const byTime = input.segments
      .map((segment) => ({
        segment,
        distance: Math.abs(segment.startTime - input.timestampSeconds!),
      }))
      .sort((left, right) => left.distance - right.distance)[0];

    if (!byTime) return null;

    return {
      sourceSegmentId: byTime.segment.id ?? null,
      sourceStartTime: byTime.segment.startTime,
      sourceEndTime: byTime.segment.endTime ?? byTime.segment.startTime,
      highlightText: input.quote?.trim() || byTime.segment.text.trim(),
    };
  }

  const { segment } = best;
  return {
    sourceSegmentId: segment.id ?? null,
    sourceStartTime: segment.startTime,
    sourceEndTime: segment.endTime ?? segment.startTime,
    highlightText: input.quote?.trim() || segment.text.trim(),
  };
}

export const TRANSCRIPT_CONTEXT_PADDING_SECONDS = 30;

export function buildTranscriptContextWindow(input: {
  segments: Array<{
    id: string;
    text: string;
    startTime: number;
    endTime: number;
  }>;
  matchStartTime: number;
  matchEndTime: number;
  paddingSeconds?: number;
}): Array<{
  id: string;
  text: string;
  startTime: number;
  endTime: number;
}> {
  const padding = input.paddingSeconds ?? TRANSCRIPT_CONTEXT_PADDING_SECONDS;
  const windowStart = Math.max(0, input.matchStartTime - padding);
  const windowEnd = input.matchEndTime + padding;

  return input.segments.filter(
    (segment) =>
      segment.endTime >= windowStart && segment.startTime <= windowEnd,
  );
}
