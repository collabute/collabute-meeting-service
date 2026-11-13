import { Injectable, Logger } from '@nestjs/common';
import {
  RoomAudioRecorderService,
  ROOM_AUDIO_BYTES_PER_SECOND,
  WAV_HEADER_BYTES,
  writeWavHeader,
} from '../audio/room-audio-recorder.service';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import { DeepgramService } from './deepgram.service';
import {
  type AudioPiece,
  type SpeakerSpan,
  audioTimeToEpoch,
  isRoomVoiceChunk,
  relabelRoomChunks,
} from './room-speaker-relabel.util';

const BYTES_PER_SECOND = ROOM_AUDIO_BYTES_PER_SECOND;
/** Silence placed between pieces that don't follow on from each other, seconds. */
const PIECE_GAP_SECONDS = 1;
/** Longest stored audio the pass will send: 2 h is about 230 MB of PCM. */
const MAX_AUDIO_SECONDS = 2 * 60 * 60;
/**
 * Time budget for the whole pass, including waiting for another meeting's
 * pass to finish, so a slow provider never holds up the transcript.
 */
const RELABEL_TIMEOUT_MS = 180_000;
/** Deepgram request timeout, inside the budget (the SDK default is 60 s). */
const DEEPGRAM_TIMEOUT_SECONDS = 150;

/** Settles with `work`, or rejects as soon as `signal` aborts, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Separates the speakers of a meeting-room recording again from the whole
 * stored audio once the meeting ends. Live diarization only sees a few seconds
 * at a time and restarts its numbering when its connection does; the
 * whole-recording pass gets roughly half as many words onto the wrong person.
 *
 * The stored segments are stitched into one WAV in S3 a piece at a time, and
 * Deepgram reads it from a short-lived URL, so the recording is never held in
 * memory. One pass runs at a time per process.
 */
@Injectable()
export class RoomSpeakerRelabelService {
  private readonly logger = new Logger(RoomSpeakerRelabelService.name);
  /** Settles once the latest pass to claim a turn is done; the next one waits on it. */
  private lastTurn: Promise<void> = Promise.resolve();

  constructor(
    private readonly recorder: RoomAudioRecorderService,
    private readonly deepgram: DeepgramService,
  ) {}

  isEnabled(): boolean {
    return this.recorder.isEnabled() && this.deepgram.isAvailable();
  }

  /** Returns relabeled chunks, or the input unchanged whenever the pass can't run. */
  async relabel(
    meetingId: string,
    chunks: StoredTranscriptChunk[],
  ): Promise<StoredTranscriptChunk[]> {
    if (!this.isEnabled() || !chunks.some(isRoomVoiceChunk)) return chunks;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), RELABEL_TIMEOUT_MS);
    const previousTurn = this.lastTurn;
    let finishTurn!: () => void;
    this.lastTurn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    try {
      await untilAborted(previousTurn, abort.signal);
      const result = await untilAborted(this.run(meetingId, chunks, abort.signal), abort.signal);
      return result ?? chunks;
    } catch (error) {
      this.logger.warn(
        `Room speaker relabel skipped for meeting ${meetingId}: ${
          abort.signal.aborted
            ? 'out of time'
            : error instanceof Error
              ? error.message
              : String(error)
        }`,
      );
      return chunks;
    } finally {
      clearTimeout(timer);
      // A pass that gave up waiting hands on its turn only once the one ahead
      // of it is done. Every pass settles within its budget, so the line moves.
      void previousTurn.then(finishTurn);
    }
  }

  /** Deletes the meeting's stored room audio. Never throws. */
  async cleanup(meetingId: string): Promise<void> {
    try {
      await this.recorder.deleteAll(meetingId);
    } catch (error) {
      this.logger.warn(
        `Room audio cleanup failed for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async run(
    meetingId: string,
    chunks: StoredTranscriptChunk[],
    signal: AbortSignal,
  ): Promise<StoredTranscriptChunk[] | null> {
    const segments = await this.recorder.listSegments(meetingId);
    if (segments.length === 0) return null;

    // Lay the pieces out from their stored sizes, so the WAV can be written
    // front to back while reading one piece at a time.
    const pieces: AudioPiece[] = [];
    const placements: Array<{ key: string; offset: number; bytes: number }> = [];
    let audioSeconds = 0;
    let totalBytes = 0;
    let previousEnd: number | null = null;
    for (const segment of segments) {
      const bytes = segment.bytes ?? 0;
      if (bytes <= 0) continue;
      const duration = bytes / BYTES_PER_SECOND;
      const epochStart = segment.startMs / 1000;
      if (previousEnd !== null && Math.abs(epochStart - previousEnd) > 0.05) {
        audioSeconds += PIECE_GAP_SECONDS;
        totalBytes += PIECE_GAP_SECONDS * BYTES_PER_SECOND;
      }
      if (audioSeconds + duration > MAX_AUDIO_SECONDS) {
        this.logger.warn(`Room audio for meeting ${meetingId} is too long to relabel`);
        return null;
      }
      placements.push({ key: segment.key, offset: totalBytes, bytes });
      pieces.push({ audioStart: audioSeconds, epochStart, duration });
      audioSeconds += duration;
      totalBytes += bytes;
      previousEnd = epochStart + duration;
    }
    if (placements.length === 0) return null;

    const url = await this.recorder.storeRecording(
      meetingId,
      this.wavChunks(placements, totalBytes, signal),
      signal,
    );
    const result = await this.deepgram.transcribeUrl(url, {
      timeoutSeconds: DEEPGRAM_TIMEOUT_SECONDS,
      abortSignal: signal,
    });
    const spans: SpeakerSpan[] = [];
    for (const segment of result.segments) {
      const start = audioTimeToEpoch(pieces, segment.startTime);
      const end = audioTimeToEpoch(pieces, segment.endTime);
      if (start === null || end === null) continue;
      spans.push({ start, end, speaker: segment.speaker });
    }

    const relabeled = relabelRoomChunks(chunks, spans);
    if (!relabeled) {
      this.logger.warn(
        `Room speaker relabel skipped for meeting ${meetingId}: stored audio doesn't line up with enough of the transcript`,
      );
      return null;
    }
    // Close voices merge differently from pass to pass, and lines at a turn
    // change are where the two passes disagree most. A pass that hears no more
    // voices than the live labels moves those lines without separating anyone.
    const wholeVoices = new Set(spans.map((span) => span.speaker)).size;
    const liveVoices = new Set(
      chunks
        .filter(isRoomVoiceChunk)
        .map((chunk) => chunk.speaker)
        .filter((speaker) => speaker.startsWith('them-')),
    ).size;
    if (wholeVoices <= liveVoices) {
      this.logger.log(
        `Kept live room speakers for meeting ${meetingId}: the whole-recording pass heard ${wholeVoices} voice(s), live heard ${liveVoices}`,
      );
      return null;
    }
    const changed = relabeled.filter((chunk, index) => chunk !== chunks[index]).length;
    this.logger.log(
      `Relabeled room speakers for meeting ${meetingId}: ${result.speakerCount} speaker(s), ${changed}/${chunks.length} chunk(s) changed`,
    );
    return relabeled;
  }

  /**
   * The WAV in order: header, then each stored piece read one at a time,
   * with silence wherever the layout leaves a gap. A piece shorter than its
   * stored size is padded with silence and a longer one cut, so every piece
   * sits exactly where its timing says.
   */
  private async *wavChunks(
    placements: Array<{ key: string; offset: number; bytes: number }>,
    dataBytes: number,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const header = Buffer.alloc(WAV_HEADER_BYTES);
    writeWavHeader(header, dataBytes);
    yield header;
    let written = 0;
    for (const placement of placements) {
      if (signal.aborted) throw new Error('aborted');
      if (placement.offset > written) yield Buffer.alloc(placement.offset - written);
      const pcm = await this.recorder.readSegment(placement.key);
      if (pcm.length >= placement.bytes) {
        yield pcm.subarray(0, placement.bytes);
      } else {
        yield pcm;
        yield Buffer.alloc(placement.bytes - pcm.length);
      }
      written = placement.offset + placement.bytes;
    }
  }
}
