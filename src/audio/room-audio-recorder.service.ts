import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AudioStorageService } from './audio-storage.service';

/** Room audio is stored as 16 kHz mono 16-bit PCM, the same format live transcription uses. */
export const ROOM_AUDIO_SAMPLE_RATE = 16_000;
const BYTES_PER_MS = (ROOM_AUDIO_SAMPLE_RATE * 2) / 1000;
/** Upload a segment once it holds this much audio. */
const SEGMENT_MAX_MS = 60_000;
/** Jitter between a chunk's timestamp and the previous chunk's end that still counts as continuous. */
const CONTINUOUS_TOLERANCE_MS = 750;
/**
 * Deepgram closes a live socket after roughly 10 s without audio, and the next
 * chunk opens a new session timed from that chunk's wall-clock timestamp.
 * Shorter gaps stay inside one session, whose transcript times count samples
 * and ignore the gap, so the recorder does the same to stay aligned with it.
 */
const SESSION_BREAK_GAP_MS = 10_000;

interface OpenSegment {
  /** Transcript-timeline time (epoch ms) of the segment's first sample. */
  startMs: number;
  /** Transcript-timeline time (epoch ms) just after the last sample. */
  endMs: number;
  /** Wall-clock timestamp the next chunk is expected at. */
  nextWallMs: number;
  parts: Buffer[];
}

export interface RoomAudioSegmentRef {
  key: string;
  startMs: number;
}

/**
 * Keeps a temporary copy of meeting-room microphone audio in S3, so the
 * meeting's speakers can be separated again from the whole recording after it
 * ends. The copy is deleted once the transcript is saved.
 */
@Injectable()
export class RoomAudioRecorderService {
  private readonly logger = new Logger(RoomAudioRecorderService.name);
  private readonly enabled: boolean;
  private readonly segments = new Map<string, OpenSegment>();
  private readonly uploads = new Map<string, Set<Promise<void>>>();

  constructor(
    configService: ConfigService,
    private readonly storage: AudioStorageService,
  ) {
    const flag = configService.get<string | boolean>('ROOM_AUDIO_RELABEL_ENABLED');
    this.enabled = (flag === true || flag === 'true') && storage.isEnabled();
    if (this.enabled) {
      this.logger.log('Meeting-room audio relabeling enabled');
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  static prefix(meetingId: string): string {
    return `meetings/${meetingId}/room-audio/`;
  }

  /** Parses a segment key back into its start time. */
  static parseKey(key: string): RoomAudioSegmentRef | null {
    const match = /\/room-audio\/(\d+)-[a-z0-9]+\.pcm$/u.exec(key);
    return match ? { key, startMs: Number(match[1]) } : null;
  }

  append(input: {
    meetingId: string;
    timestamp: number;
    sampleRate: number;
    channels: number;
    data: string;
  }): void {
    if (!this.enabled) return;
    if (input.sampleRate !== ROOM_AUDIO_SAMPLE_RATE || input.channels !== 1) return;
    const pcm = float32Base64ToPcm16(input.data);
    if (pcm.length === 0) return;
    const durationMs = pcm.length / BYTES_PER_MS;

    let segment = this.segments.get(input.meetingId);
    let startMs = input.timestamp;
    if (segment) {
      const gap = input.timestamp - segment.nextWallMs;
      const continuous = Math.abs(gap) <= CONTINUOUS_TOLERANCE_MS;
      const full = segment.endMs - segment.startMs >= SEGMENT_MAX_MS;
      if (continuous && !full) {
        segment.parts.push(pcm);
        segment.endMs += durationMs;
        segment.nextWallMs = input.timestamp + durationMs;
        return;
      }
      // A short pause stays on the live session's sample-counted timeline.
      startMs = gap < SESSION_BREAK_GAP_MS ? segment.endMs : input.timestamp;
      this.upload(input.meetingId, segment);
    }
    segment = {
      startMs,
      endMs: startMs + durationMs,
      nextWallMs: input.timestamp + durationMs,
      parts: [pcm],
    };
    this.segments.set(input.meetingId, segment);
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
    const keys = await this.storage.listKeys(RoomAudioRecorderService.prefix(meetingId));
    return keys
      .map((key) => RoomAudioRecorderService.parseKey(key))
      .filter((ref): ref is RoomAudioSegmentRef => ref !== null)
      .sort((left, right) => left.startMs - right.startMs);
  }

  async readSegment(key: string): Promise<Buffer> {
    return this.storage.getObject(key);
  }

  async deleteAll(meetingId: string): Promise<void> {
    if (!this.storage.isEnabled()) return;
    this.segments.delete(meetingId);
    const deleted = await this.storage.deletePrefix(RoomAudioRecorderService.prefix(meetingId));
    if (deleted > 0) {
      this.logger.log(`Deleted ${deleted} room audio segment(s) for meeting ${meetingId}`);
    }
  }

  private upload(meetingId: string, segment: OpenSegment): void {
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

export function float32Base64ToPcm16(data: string): Buffer {
  const raw = Buffer.from(data, 'base64');
  const sampleCount = Math.floor(raw.length / 4);
  const out = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.max(-1, Math.min(1, raw.readFloatLE(i * 4)));
    out.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  return out;
}

/** Builds a 16 kHz mono 16-bit WAV file from PCM. */
export function pcm16ToWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(ROOM_AUDIO_SAMPLE_RATE, 24);
  header.writeUInt32LE(ROOM_AUDIO_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
