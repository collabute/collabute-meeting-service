import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import type { SpeakerLabel } from './transcription.types';

/** One stretch of speech from the whole-recording pass, in epoch seconds. */
export interface SpeakerSpan {
  start: number;
  end: number;
  speaker: string;
}

/** Where a piece of stored audio sits in the stitched file and on the transcript timeline. */
export interface AudioPiece {
  /** Offset into the stitched audio, seconds. */
  audioStart: number;
  /** Transcript-timeline time of the piece's first sample, epoch seconds. */
  epochStart: number;
  duration: number;
}

/** A chunk with no overlapping span takes the nearest one within this distance, seconds. */
const NEAREST_SPAN_MAX_DISTANCE = 5;

export function isRoomVoiceChunk(chunk: StoredTranscriptChunk): boolean {
  return (
    chunk.source === 'microphone' && (chunk.speaker === 'room' || chunk.speaker.startsWith('them-'))
  );
}

/** Maps a time in the stitched audio back to the transcript timeline, or null in padding. */
export function audioTimeToEpoch(pieces: AudioPiece[], audioTime: number): number | null {
  for (const piece of pieces) {
    if (audioTime >= piece.audioStart && audioTime <= piece.audioStart + piece.duration) {
      return piece.epochStart + (audioTime - piece.audioStart);
    }
  }
  return null;
}

/** Below this share of room-voice lines matched to stored audio, the live labels are kept. */
export const MIN_RELABEL_COVERAGE = 0.6;

/**
 * Gives each room-voice chunk the speaker of the whole-recording span it
 * overlaps most (or the nearest span within 5 s). Speakers are numbered by
 * first appearance. A line with no stored audio near it (a lost upload) takes
 * the whole-recording speaker its live label matched most often, so a correct
 * live label is never just wiped. Text, times and every other field stay as
 * they were. Returns null when there's nothing to relabel with, or when too
 * little of the transcript lines up with the stored audio to trust it.
 */
export function relabelRoomChunks(
  chunks: StoredTranscriptChunk[],
  spans: SpeakerSpan[],
): StoredTranscriptChunk[] | null {
  const ordered = spans
    .filter((span) => span.end > span.start)
    .sort((left, right) => left.start - right.start);
  if (ordered.length === 0) return null;

  const labels = new Map<string, SpeakerLabel>();
  for (const span of ordered) {
    if (!labels.has(span.speaker)) labels.set(span.speaker, `them-${labels.size}`);
  }

  const picks = chunks.map((chunk) =>
    isRoomVoiceChunk(chunk) ? pickSpeaker(chunk, ordered) : null,
  );
  const roomCount = chunks.filter(isRoomVoiceChunk).length;
  const matched = picks.filter((pick) => pick !== null).length;
  if (roomCount === 0 || matched / roomCount < MIN_RELABEL_COVERAGE) return null;

  // How often each live label lined up with each whole-recording speaker.
  const liveVotes = new Map<string, Map<string, number>>();
  chunks.forEach((chunk, index) => {
    const pick = picks[index];
    if (!pick || !chunk.speaker.startsWith('them-')) return;
    const votes = liveVotes.get(chunk.speaker) ?? new Map<string, number>();
    votes.set(pick, (votes.get(pick) ?? 0) + 1);
    liveVotes.set(chunk.speaker, votes);
  });

  return chunks.map((chunk, index) => {
    if (!isRoomVoiceChunk(chunk)) return chunk;
    const speaker = picks[index] ?? topVote(liveVotes.get(chunk.speaker));
    const label: SpeakerLabel = speaker ? labels.get(speaker)! : 'room';
    return label === chunk.speaker ? chunk : { ...chunk, speaker: label };
  });
}

function topVote(votes: Map<string, number> | undefined): string | null {
  if (!votes || votes.size === 0) return null;
  return [...votes.entries()].sort((left, right) => right[1] - left[1])[0]![0];
}

function pickSpeaker(chunk: StoredTranscriptChunk, spans: SpeakerSpan[]): string | null {
  const start = chunk.startTime;
  const end = Math.max(chunk.endTime, chunk.startTime);
  const overlap = new Map<string, number>();
  for (const span of spans) {
    if (span.start > end) break;
    const shared = Math.min(end, span.end) - Math.max(start, span.start);
    if (shared > 0) overlap.set(span.speaker, (overlap.get(span.speaker) ?? 0) + shared);
  }
  if (overlap.size > 0) {
    return [...overlap.entries()].sort((left, right) => right[1] - left[1])[0]![0];
  }

  const middle = (start + end) / 2;
  let best: { speaker: string; distance: number } | null = null;
  for (const span of spans) {
    const distance = middle < span.start ? span.start - middle : Math.max(0, middle - span.end);
    if (!best || distance < best.distance) best = { speaker: span.speaker, distance };
  }
  return best && best.distance <= NEAREST_SPAN_MAX_DISTANCE ? best.speaker : null;
}
