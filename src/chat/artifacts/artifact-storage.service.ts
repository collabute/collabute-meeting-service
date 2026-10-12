import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const PRESIGNED_URL_TTL_SECONDS = 15 * 60;

export type ArtifactObjectRole = 'file' | 'source';

export function buildArtifactObjectKey(
  organizationId: string,
  artifactId: string,
  role: ArtifactObjectRole,
  extension: string,
): string {
  return `artifacts/${organizationId}/${artifactId}/${role}.${extension}`;
}

/**
 * S3 storage for chat artifacts. Same credentials as audio storage; bucket is
 * S3_ARTIFACTS_BUCKET, falling back to S3_BUCKET.
 */
@Injectable()
export class ArtifactStorageService {
  private readonly logger = new Logger(ArtifactStorageService.name);
  private readonly s3Client: S3Client | null = null;
  private readonly bucket: string;

  constructor(private readonly configService: ConfigService) {
    const endpoint = this.configService.get<string>('S3_ENDPOINT');
    this.bucket =
      this.configService.get<string>('S3_ARTIFACTS_BUCKET') ||
      this.configService.get<string>('S3_BUCKET') ||
      'audio-chunks';

    if (endpoint) {
      this.s3Client = new S3Client({
        endpoint,
        region: this.configService.get<string>('S3_REGION') || 'auto',
        credentials: {
          accessKeyId: this.configService.get<string>('S3_ACCESS_KEY') || '',
          secretAccessKey: this.configService.get<string>('S3_SECRET_KEY') || '',
        },
        forcePathStyle: true,
      });
    } else {
      this.logger.warn('S3 storage not configured - chat artifacts disabled');
    }
  }

  isEnabled(): boolean {
    return this.s3Client !== null;
  }

  async put(key: string, body: Buffer | string, contentType: string): Promise<void> {
    await this.client().send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async getText(key: string): Promise<string> {
    const response = await this.client().send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body) {
      throw new Error('Empty response from S3');
    }
    return response.Body.transformToString('utf-8');
  }

  async getPresignedUrl(key: string, contentType?: string): Promise<string> {
    return getSignedUrl(
      this.client(),
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(contentType ? { ResponseContentType: contentType } : {}),
      }),
      { expiresIn: PRESIGNED_URL_TTL_SECONDS },
    );
  }

  private client(): S3Client {
    if (!this.s3Client) {
      throw new Error('S3 storage not configured');
    }
    return this.s3Client;
  }
}
