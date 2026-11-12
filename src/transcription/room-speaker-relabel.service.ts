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
/** Longest stored audio the pass will send: 2 h is about 230 MB of PCM, held once in memory. */
const MAX_AUDIO_SECONDS = 2 * 60 * 60;
/** Time budget for the whole pass, so a slow provider never holds up the transcript. */
const RELABEL_TIMEOUT_MS = 180_000;
/** Deepgram request timeout, inside the budget (the SDK default is 60 s). */
const DEEPGRAM_TIMEOUT_SECONDS = 150;

/**
 * Separates the speakers of a meeting-room recording again from the whole
 * stored audio once the meeting ends. Live diarization only sees a few seconds
 * at a time and restarts its numbering when its connection does; the
 * whole-recording pass gets roughly half as many words onto the wrong person.
 */
@Injectable()
export class RoomSpeakerRelabelService {
  private readonly logger = new Logger(RoomSpeakerRelabelService.name);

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
    try {
      const result = await this.run(meetingId, chunks, abort.signal);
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

    // Lay the pieces out from their stored sizes, then read each one straight
    // into a single WAV buffer, so the audio is held in memory once.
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

    const wav = Buffer.alloc(WAV_HEADER_BYTES + totalBytes);
    writeWavHeader(wav, totalBytes);
    for (const placement of placements) {
      if (signal.aborted) throw new Error('aborted');
      const pcm = await this.recorder.readSegment(placement.key);
      pcm.copy(wav, WAV_HEADER_BYTES + placement.offset, 0, Math.min(pcm.length, placement.bytes));
    }

    const result = await this.deepgram.transcribe(wav, {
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
    const changed = relabeled.filter((chunk, index) => chunk !== chunks[index]).length;
    this.logger.log(
      `Relabeled room speakers for meeting ${meetingId}: ${result.speakerCount} speaker(s), ${changed}/${chunks.length} chunk(s) changed`,
    );
    return relabeled;
  }
}
