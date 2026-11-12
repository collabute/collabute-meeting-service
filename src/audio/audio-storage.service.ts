import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';

@Injectable()
export class AudioStorageService {
  private readonly logger = new Logger(AudioStorageService.name);
  private readonly s3Client: S3Client | null = null;
  private readonly bucket: string;
  private readonly enabled: boolean;

  constructor(private readonly configService: ConfigService) {
    const endpoint = this.configService.get<string>('S3_ENDPOINT');
    this.bucket = this.configService.get<string>('S3_BUCKET') || 'audio-chunks';

    if (endpoint) {
      const accessKeyId = this.configService.get<string>('S3_ACCESS_KEY');
      const secretAccessKey = this.configService.get<string>('S3_SECRET_KEY');
      this.s3Client = new S3Client({
        endpoint,
        region: this.configService.get<string>('S3_REGION') || 'auto',
        // Without static keys the SDK uses its default chain (the ECS task or EC2 instance role).
        ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
        forcePathStyle: true,
      });
      this.enabled = true;
      this.logger.log('S3 storage configured');
    } else {
      this.enabled = false;
      this.logger.warn('S3 storage not configured');
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  async uploadChunk(
    meetingId: string,
    sequenceNumber: number,
    data: Buffer,
    mimeType: string,
  ): Promise<string> {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }

    const extension = this.extensionForMimeType(mimeType);
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 24);
    const key = `meetings/${meetingId}/chunks/${sequenceNumber}-${digest}.${extension}`;

    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentType: mimeType,
      }),
    );

    return `s3://${this.bucket}/${key}`;
  }

  async deleteChunk(storageUrl: string): Promise<void> {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }

    const prefix = `s3://${this.bucket}/`;
    if (!storageUrl.startsWith(prefix)) {
      throw new Error('Audio chunk storage URL does not belong to the configured bucket');
    }

    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: storageUrl.slice(prefix.length),
      }),
    );
  }

  /** Stores an object under a meeting-scoped key and returns its key. */
  async putObject(key: string, body: Buffer, contentType: string): Promise<string> {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }
    await this.s3Client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
    return key;
  }

  async listObjects(prefix: string): Promise<Array<{ key: string; size: number }>> {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }
    const objects: Array<{ key: string; size: number }> = [];
    let continuationToken: string | undefined;
    do {
      const page = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const item of page.Contents ?? []) {
        if (item.Key) objects.push({ key: item.Key, size: item.Size ?? 0 });
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
    return objects;
  }

  async getObject(key: string): Promise<Buffer> {
    return this.downloadChunk(`s3://${this.bucket}/${key}`);
  }

  /** Deletes every object under a prefix; returns how many were deleted. */
  async deletePrefix(prefix: string): Promise<number> {
    const keys = (await this.listObjects(prefix)).map((object) => object.key);
    await Promise.all(
      keys.map((key) =>
        this.s3Client!.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })),
      ),
    );
    return keys.length;
  }

  private extensionForMimeType(mimeType: string): string {
    const normalized = mimeType.toLowerCase();
    if (normalized.includes('wav')) return 'wav';
    if (normalized.includes('mp4') || normalized.includes('m4a')) return 'm4a';
    if (normalized.includes('ogg')) return 'ogg';
    if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'mp3';
    return 'webm';
  }

  async downloadChunk(storageUrl: string): Promise<Buffer> {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }

    const key = storageUrl.replace(`s3://${this.bucket}/`, '');

    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );

    const stream = response.Body;
    if (!stream) {
      throw new Error('Empty response from S3');
    }

    const chunks: Uint8Array[] = [];
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }

    return Buffer.concat(chunks);
  }

  async getPresignedUrl(storageUrl: string): Promise<string> {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }

    const key = storageUrl.replace(`s3://${this.bucket}/`, '');

    return getSignedUrl(
      this.s3Client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
      { expiresIn: 3600 },
    );
  }
}
