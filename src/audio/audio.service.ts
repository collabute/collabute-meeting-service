import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { DrizzleService, audioChunks, meetings } from '../database';
import { AudioStorageService } from './audio-storage.service';
import { RoomAudioRecorderService } from './room-audio-recorder.service';
import type { AudioChunkUpload } from './audio.types';

@Injectable()
export class AudioService {
  private readonly logger = new Logger(AudioService.name);
  private readonly realtimeClaimLeaseMs = 30_000;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly storage: AudioStorageService,
    @Optional()
    private readonly roomAudio?: RoomAudioRecorderService,
  ) {}

  async uploadChunk(
    meetingId: string,
    organizationId: string,
    data: AudioChunkUpload,
    beforePersist?: () => Promise<void>,
  ) {
    // Verify meeting exists and belongs to org
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot upload to this meeting');
    }

    // Sequence number is the idempotency key used by desktop/mobile clients.
    // A response can be lost after the database commit; returning the existing
    // row makes retrying that exact chunk safe instead of surfacing a unique
    // constraint error.
    const [existing] = await this.drizzle.db
      .select()
      .from(audioChunks)
      .where(
        and(
          eq(audioChunks.meetingId, meetingId),
          eq(audioChunks.sequenceNumber, data.sequenceNumber),
        ),
      )
      .limit(1);

    if (existing) {
      return {
        id: existing.id,
        sequenceNumber: existing.sequenceNumber,
        duration: existing.duration,
        created: false,
        meetingStatus: meeting.status,
        status: existing.status,
      };
    }

    if (meeting.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Meeting is not in progress');
    }

    // Decode base64
    const rawBuffer = Buffer.from(data.data, 'base64');
    let storageBuffer: Buffer<ArrayBufferLike> = rawBuffer;
    let storageMimeType = data.mimeType;

    if (data.mimeType.toLowerCase() === 'audio/x-float32') {
      if (!data.sampleRate || !data.channels || !data.samples) {
        throw new BadRequestException('Float32 audio metadata is required');
      }
      if (rawBuffer.length !== data.samples * data.channels * 4) {
        throw new BadRequestException('Float32 audio byte length does not match its metadata');
      }
      storageBuffer = this.wrapFloat32AsWav(rawBuffer, data.sampleRate, data.channels);
      storageMimeType = 'audio/wav';
    }

    // Upload to S3
    const storageUrl = await this.storage.uploadChunk(
      meetingId,
      data.sequenceNumber,
      storageBuffer,
      storageMimeType,
    );

    try {
      await beforePersist?.();
    } catch (error) {
      await this.storage.deleteChunk(storageUrl).catch(() => undefined);
      throw error;
    }

    // Save to database
    const [inserted] = await this.drizzle.db
      .insert(audioChunks)
      .values({
        meetingId,
        sequenceNumber: data.sequenceNumber,
        startTime: data.startTime,
        endTime: data.endTime,
        duration: data.duration,
        storageUrl,
        mimeType: storageMimeType,
        sizeBytes: storageBuffer.length,
        status: 'RECEIVED',
      })
      .onConflictDoNothing({
        target: [audioChunks.meetingId, audioChunks.sequenceNumber],
      })
      .returning();

    const chunk =
      inserted ??
      (
        await this.drizzle.db
          .select()
          .from(audioChunks)
          .where(
            and(
              eq(audioChunks.meetingId, meetingId),
              eq(audioChunks.sequenceNumber, data.sequenceNumber),
            ),
          )
          .limit(1)
      )[0];

    if (!chunk) {
      throw new Error('Audio chunk was uploaded but could not be persisted');
    }

    if (!inserted && chunk.storageUrl !== storageUrl) {
      // A concurrent request won the idempotency race with different bytes.
      // Keep the canonical row/object pair intact and remove this orphan.
      await this.storage.deleteChunk(storageUrl);
    }

    this.logger.log(`Uploaded audio chunk ${data.sequenceNumber} for meeting ${meetingId}`);

    return {
      id: chunk.id,
      sequenceNumber: chunk.sequenceNumber,
      duration: chunk.duration,
      created: Boolean(inserted),
      meetingStatus: meeting.status,
      status: chunk.status,
    };
  }

  async getChunks(meetingId: string, organizationId: string) {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot access this meeting');
    }

    const chunks = await this.drizzle.db
      .select()
      .from(audioChunks)
      .where(eq(audioChunks.meetingId, meetingId))
      .orderBy(audioChunks.sequenceNumber);

    return chunks.map((c) => ({
      id: c.id,
      sequenceNumber: c.sequenceNumber,
      duration: c.duration,
      startTime: c.startTime,
      endTime: c.endTime,
      status: c.status,
    }));
  }

  async getCaptureContext(meetingId: string, organizationId: string) {
    const [meeting] = await this.drizzle.db
      .select({
        id: meetings.id,
        organizationId: meetings.organizationId,
        captureOccurrenceId: meetings.captureOccurrenceId,
      })
      .from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.organizationId, organizationId)))
      .limit(1);
    if (!meeting) throw new NotFoundException('Meeting not found');
    return meeting;
  }

  async claimForRealtime(meetingId: string, sequenceNumber: number): Promise<boolean> {
    const staleBefore = new Date(Date.now() - this.realtimeClaimLeaseMs);
    const [claimed] = await this.drizzle.db
      .update(audioChunks)
      .set({ status: 'PROCESSING', processedAt: new Date() })
      .where(
        and(
          eq(audioChunks.meetingId, meetingId),
          eq(audioChunks.sequenceNumber, sequenceNumber),
          or(
            eq(audioChunks.status, 'RECEIVED'),
            and(
              eq(audioChunks.status, 'PROCESSING'),
              or(isNull(audioChunks.processedAt), lt(audioChunks.processedAt, staleBefore)),
            ),
          ),
        ),
      )
      .returning({ id: audioChunks.id });
    return Boolean(claimed);
  }

  async markRealtimeTranscribed(meetingId: string, sequenceNumber: number): Promise<void> {
    await this.drizzle.db
      .update(audioChunks)
      .set({ status: 'TRANSCRIBED', processedAt: new Date() })
      .where(
        and(
          eq(audioChunks.meetingId, meetingId),
          eq(audioChunks.sequenceNumber, sequenceNumber),
          eq(audioChunks.status, 'PROCESSING'),
        ),
      );
  }

  async releaseRealtimeClaim(meetingId: string, sequenceNumber: number): Promise<void> {
    await this.drizzle.db
      .update(audioChunks)
      .set({ status: 'RECEIVED', processedAt: null })
      .where(
        and(
          eq(audioChunks.meetingId, meetingId),
          eq(audioChunks.sequenceNumber, sequenceNumber),
          eq(audioChunks.status, 'PROCESSING'),
        ),
      );
  }

  async deleteChunks(meetingId: string, organizationId: string) {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot delete audio from this meeting');
    }

    const chunks = await this.drizzle.db
      .select()
      .from(audioChunks)
      .where(eq(audioChunks.meetingId, meetingId));

    await Promise.all(chunks.map((chunk) => this.storage.deleteChunk(chunk.storageUrl)));
    if (this.roomAudio) {
      // Room audio is a temporary copy; failing to list or delete it must not block the delete.
      await this.roomAudio
        .deleteAll(meetingId)
        .catch((error: unknown) =>
          this.logger.warn(
            `Room audio cleanup failed for meeting ${meetingId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
    }
    await this.drizzle.db.delete(audioChunks).where(eq(audioChunks.meetingId, meetingId));

    this.logger.log(`Deleted ${chunks.length} audio chunks for meeting ${meetingId}`);
    return { deleted: chunks.length };
  }

  private wrapFloat32AsWav(data: Buffer, sampleRate: number, channels: number): Buffer {
    const header = Buffer.alloc(44);
    const blockAlign = channels * 4;
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(3, 20); // IEEE Float PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * blockAlign, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(32, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  }
}
