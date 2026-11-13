import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RoomAudioStorageService } from './room-audio-storage.service';

/** Room audio is stored as 16 kHz mono 16-bit PCM, the same format live transcription sends. */
export const ROOM_AUDIO_SAMPLE_RATE = 16_000;
export const ROOM_AUDIO_BYTES_PER_SECOND = ROOM_AUDIO_SAMPLE_RATE * 2;
/** Upload a segment once it holds this much audio. */
const SEGMENT_MAX_MS = 60_000;
/** Rounding slack when deciding whether audio follows on from the open segment. */
const CONTINUOUS_TOLERANCE_MS = 5;
/** Upload the open segment once no audio has been added for this long. */
const IDLE_FLUSH_MS = 10_000;
/** Longest shutdown waits for the last uploads. */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000;
/** How long the whole-meeting recording URL handed to the speaker pass stays valid. */
const RECORDING_URL_TTL_SECONDS = 5 * 60;

interface OpenSegment {
  /** Transcript-timeline time (epoch ms) of the segment's first sample. */
  startMs: number;
  /** Transcript-timeline time (epoch ms) just after the last sample. */
  endMs: number;
  parts: Buffer[];
  /** Uploads the segment once audio stops arriving, wherever the live session ended. */
  idleTimer: NodeJS.Timeout;
}

export interface RoomAudioSegmentRef {
  key: string;
  startMs: number;
  /** Stored size in bytes, when listed from storage. */
  bytes?: number;
}

/**
 * Keeps a temporary copy of meeting-room microphone audio in S3, so the
 * meeting's speakers can be separated again from the whole recording after it
 * ends. Each piece of audio is stored at its time on the live transcript's
 * timeline, which the live provider passes in. The copy is deleted once the
 * transcript is saved.
 */
@Injectable()
export class RoomAudioRecorderService implements OnModuleDestroy {
  private readonly logger = new Logger(RoomAudioRecorderService.name);
  private readonly enabled: boolean;
  private readonly segments = new Map<string, OpenSegment>();
  private readonly uploads = new Map<string, Set<Promise<void>>>();

  constructor(
    configService: ConfigService,
    private readonly storage: RoomAudioStorageService,
  ) {
    const flag = configService.get<string | boolean>('ROOM_AUDIO_RELABEL_ENABLED');
    this.enabled = (flag === true || flag === 'true') && storage.isEnabled();
    if (this.enabled) {
      this.logger.log('Meeting-room audio relabeling enabled');
    }
  }

  /** Uploads every open segment and waits a bounded time for the uploads to finish. */
  async onModuleDestroy(): Promise<void> {
    for (const [meetingId, segment] of [...this.segments]) this.upload(meetingId, segment);
    const pending = [...this.uploads.values()].flatMap((uploads) => [...uploads]);
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Everything stored for a meeting. `room-audio/` is what the bucket's lifecycle rule expires. */
  static prefix(meetingId: string): string {
    return `room-audio/${meetingId}/`;
  }

  /** Parses a segment key back into its start time. */
  static parseKey(key: string): RoomAudioSegmentRef | null {
    const match = /^room-audio\/[^/]+\/(\d+)-[a-z0-9]+\.pcm$/u.exec(key);
    return match ? { key, startMs: Number(match[1]) } : null;
  }

  /**
   * Adds 16 kHz mono 16-bit PCM that starts at `timelineMs` on the live
   * transcript's timeline. Audio that doesn't follow on from the open segment
   * (a new live session, a gap) starts a new segment.
   */
  append(meetingId: string, timelineMs: number, pcm: Buffer): void {
    if (!this.enabled || pcm.length === 0) return;
    const durationMs = (pcm.length / ROOM_AUDIO_BYTES_PER_SECOND) * 1000;

    const segment = this.segments.get(meetingId);
    if (segment) {
      const followsOn = Math.abs(timelineMs - segment.endMs) <= CONTINUOUS_TOLERANCE_MS;
      const full = segment.endMs - segment.startMs >= SEGMENT_MAX_MS;
      if (followsOn && !full) {
        segment.parts.push(pcm);
        segment.endMs += durationMs;
        segment.idleTimer.refresh();
        return;
      }
      this.upload(meetingId, segment);
    }
    const opened: OpenSegment = {
      startMs: timelineMs,
      endMs: timelineMs + durationMs,
      parts: [pcm],
      idleTimer: setTimeout(() => {
        if (this.segments.get(meetingId) === opened) this.upload(meetingId, opened);
      }, IDLE_FLUSH_MS).unref(),
    };
    this.segments.set(meetingId, opened);
  }

  /** Uploads the open segment and waits for every pending upload of the meeting. */
  async flush(meetingId: string): Promise<void> {
    const segment = this.segments.get(meetingId);
    if (segment) this.upload(meetingId, segment);
    const pending = this.uploads.get(meetingId);
    if (pending) await Promise.allSettled([...pending]);
  }

  async listSegments(meetingId: string): Promise<RoomAudioSegmentRef[]> {
    if (!this.storage.isEnabled()) return [];
    const objects = await this.storage.listObjects(RoomAudioRecorderService.prefix(meetingId));
    return objects
      .flatMap(({ key, size }): RoomAudioSegmentRef[] => {
        const ref = RoomAudioRecorderService.parseKey(key);
        return ref ? [{ ...ref, bytes: size }] : [];
      })
      .sort((left, right) => left.startMs - right.startMs);
  }

  async readSegment(key: string): Promise<Buffer> {
    return this.storage.getObject(key);
  }

  /**
   * Stores a whole-meeting WAV under the meeting's prefix, where deleteAll
   * removes it and listSegments doesn't see it, holding only a part of it in
   * memory at a time. Returns a short-lived URL to read it.
   */
  async storeRecording(
    meetingId: string,
    wav: AsyncIterable<Buffer>,
    signal?: AbortSignal,
  ): Promise<string> {
    const key = `${RoomAudioRecorderService.prefix(meetingId)}recording.wav`;
    await this.storage.putObjectInParts(key, wav, 'audio/wav', signal);
    return this.storage.presignGetUrl(key, RECORDING_URL_TTL_SECONDS);
  }

  async deleteAll(meetingId: string): Promise<void> {
    if (!this.storage.isEnabled()) return;
    const segment = this.segments.get(meetingId);
    if (segment) clearTimeout(segment.idleTimer);
    this.segments.delete(meetingId);
    const deleted = await this.storage.deletePrefix(RoomAudioRecorderService.prefix(meetingId));
    if (deleted > 0) {
      this.logger.log(`Deleted ${deleted} room audio segment(s) for meeting ${meetingId}`);
    }
  }

  private upload(meetingId: string, segment: OpenSegment): void {
    clearTimeout(segment.idleTimer);
    if (this.segments.get(meetingId) === segment) this.segments.delete(meetingId);
    const body = Buffer.concat(segment.parts);
    const suffix = Math.random().toString(36).slice(2, 10);
    const key = `${RoomAudioRecorderService.prefix(meetingId)}${Math.round(segment.startMs)}-${suffix}.pcm`;
    const pending = this.uploads.get(meetingId) ?? new Set<Promise<void>>();
    this.uploads.set(meetingId, pending);
    const task = this.storage
      .putObject(key, body, 'audio/L16; rate=16000; channels=1')
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.warn(
          `Room audio segment upload failed for meeting ${meetingId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        pending.delete(task);
        if (pending.size === 0) this.uploads.delete(meetingId);
      });
    pending.add(task);
  }
}

const WAV_HEADER_BYTES = 44;

/** Writes a 16 kHz mono 16-bit WAV header for `dataBytes` of PCM into the start of `target`. */
export function writeWavHeader(target: Buffer, dataBytes: number): void {
  target.write('RIFF', 0, 'ascii');
  target.writeUInt32LE(36 + dataBytes, 4);
  target.write('WAVE', 8, 'ascii');
  target.write('fmt ', 12, 'ascii');
  target.writeUInt32LE(16, 16);
  target.writeUInt16LE(1, 20);
  target.writeUInt16LE(1, 22);
  target.writeUInt32LE(ROOM_AUDIO_SAMPLE_RATE, 24);
  target.writeUInt32LE(ROOM_AUDIO_BYTES_PER_SECOND, 28);
  target.writeUInt16LE(2, 32);
  target.writeUInt16LE(16, 34);
  target.write('data', 36, 'ascii');
  target.writeUInt32LE(dataBytes, 40);
}

export { WAV_HEADER_BYTES };
