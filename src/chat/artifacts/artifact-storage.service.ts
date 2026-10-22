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
 * S3 storage for chat artifacts. Each S3_ARTIFACTS_* setting falls back to the
 * matching S3_* (audio) setting; the bucket falls back to S3_BUCKET.
 */
@Injectable()
export class ArtifactStorageService {
  private readonly logger = new Logger(ArtifactStorageService.name);
  private readonly s3Client: S3Client | null = null;
  private readonly bucket: string;

  constructor(private readonly configService: ConfigService) {
    const setting = (name: string): string | undefined =>
      this.configService.get<string>(`S3_ARTIFACTS_${name}`) ||
      this.configService.get<string>(`S3_${name}`) ||
      undefined;
    const endpoint = setting('ENDPOINT');
    this.bucket = setting('BUCKET') || 'audio-chunks';

    if (endpoint) {
      const accessKeyId = setting('ACCESS_KEY');
      const secretAccessKey = setting('SECRET_KEY');
      this.s3Client = new S3Client({
        endpoint,
        region: setting('REGION') || 'auto',
        // Without static keys the SDK uses its default chain (the ECS task or EC2 instance role).
        ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
        forcePathStyle:
          this.configService.get<string>('S3_ARTIFACTS_URL_STYLE') !== 'virtual-host',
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
