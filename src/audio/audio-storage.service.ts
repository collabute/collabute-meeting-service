import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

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
      this.s3Client = new S3Client({
        endpoint,
        region: this.configService.get<string>('S3_REGION') || 'auto',
        credentials: {
          accessKeyId: this.configService.get<string>('S3_ACCESS_KEY') || '',
          secretAccessKey:
            this.configService.get<string>('S3_SECRET_KEY') || '',
        },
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

    const key = `meetings/${meetingId}/chunks/${sequenceNumber}.webm`;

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
