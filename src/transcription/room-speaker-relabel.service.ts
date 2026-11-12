import { Injectable, Logger } from '@nestjs/common';
import {
  RoomAudioRecorderService,
  pcm16ToWav,
  ROOM_AUDIO_SAMPLE_RATE,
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

const BYTES_PER_SECOND = ROOM_AUDIO_SAMPLE_RATE * 2;
/** Silence placed between pieces that don't follow on from each other, seconds. */
const PIECE_GAP_SECONDS = 1;
/** Longest stored audio the pass will send, seconds (about 230 MB of PCM). */
const MAX_AUDIO_SECONDS = 4 * 60 * 60;
/** Time budget for the whole pass, so a slow provider never holds up the transcript. */
const RELABEL_TIMEOUT_MS = 120_000;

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
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RELABEL_TIMEOUT_MS);
      });
      const result = await Promise.race([this.run(meetingId, chunks), timeout]);
      if (!result) {
        this.logger.warn(
          `Room speaker relabel skipped for meeting ${meetingId}: no result in time`,
        );
        return chunks;
      }
      return result;
    } catch (error) {
      this.logger.warn(
        `Room speaker relabel skipped for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return chunks;
    } finally {
      if (timer) clearTimeout(timer);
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
  ): Promise<StoredTranscriptChunk[] | null> {
    const segments = await this.recorder.listSegments(meetingId);
    if (segments.length === 0) return null;

    const parts: Buffer[] = [];
    const pieces: AudioPiece[] = [];
    let audioSeconds = 0;
    let previousEnd: number | null = null;
    for (const segment of segments) {
      const pcm = await this.recorder.readSegment(segment.key);
      const duration = pcm.length / BYTES_PER_SECOND;
      const epochStart = segment.startMs / 1000;
      if (previousEnd !== null && Math.abs(epochStart - previousEnd) > 0.05) {
        parts.push(Buffer.alloc(PIECE_GAP_SECONDS * BYTES_PER_SECOND));
        audioSeconds += PIECE_GAP_SECONDS;
      }
      if (audioSeconds + duration > MAX_AUDIO_SECONDS) {
        this.logger.warn(`Room audio for meeting ${meetingId} is too long to relabel`);
        return null;
      }
      parts.push(pcm);
      pieces.push({ audioStart: audioSeconds, epochStart, duration });
      audioSeconds += duration;
      previousEnd = epochStart + duration;
    }

    const result = await this.deepgram.transcribe(pcm16ToWav(Buffer.concat(parts)));
    const spans: SpeakerSpan[] = [];
    for (const segment of result.segments) {
      const start = audioTimeToEpoch(pieces, segment.startTime);
      const end = audioTimeToEpoch(pieces, segment.endTime);
      if (start === null || end === null) continue;
      spans.push({ start, end, speaker: segment.speaker });
    }

    const relabeled = relabelRoomChunks(chunks, spans);
    if (!relabeled) return null;
    const changed = relabeled.filter((chunk, index) => chunk !== chunks[index]).length;
    this.logger.log(
      `Relabeled room speakers for meeting ${meetingId}: ${result.speakerCount} speaker(s), ${changed}/${chunks.length} chunk(s) changed`,
    );
    return relabeled;
  }
}
