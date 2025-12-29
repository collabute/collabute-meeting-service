import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DrizzleService, audioChunks, meetings } from '../database';
import { AudioStorageService } from './audio-storage.service';

@Injectable()
export class AudioService {
  private readonly logger = new Logger(AudioService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly storage: AudioStorageService,
  ) {}

  async uploadChunk(
    meetingId: string,
    organizationId: string,
    data: {
      sequenceNumber: number;
      data: string; // Base64 encoded
      mimeType: string;
      duration: number;
      startTime: number;
      endTime: number;
    },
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

    // Decode base64
    const buffer = Buffer.from(data.data, 'base64');

    // Upload to S3
    const storageUrl = await this.storage.uploadChunk(
      meetingId,
      data.sequenceNumber,
      buffer,
      data.mimeType,
    );

    // Save to database
    const [chunk] = await this.drizzle.db
      .insert(audioChunks)
      .values({
        meetingId,
        sequenceNumber: data.sequenceNumber,
        startTime: data.startTime,
        endTime: data.endTime,
        duration: data.duration,
        storageUrl,
        mimeType: data.mimeType,
        sizeBytes: buffer.length,
        status: 'RECEIVED',
      })
      .returning();

    this.logger.log(
      `Uploaded audio chunk ${data.sequenceNumber} for meeting ${meetingId}`,
    );

    return {
      id: chunk.id,
      sequenceNumber: chunk.sequenceNumber,
      duration: chunk.duration,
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
}
