import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  type CompletedPart,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** Size of each part of a multipart upload but the last; S3's minimum is 5 MiB. */
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

/**
 * S3 storage for the temporary copy of meeting-room audio. It lives in the
 * files bucket next to chat artifacts (S3_ARTIFACTS_*, each falling back to
 * the matching S3_* setting), under `room-audio/`, which the bucket's
 * lifecycle rule empties after a few days in case cleanup never runs.
 */
@Injectable()
export class RoomAudioStorageService {
  private readonly logger = new Logger(RoomAudioStorageService.name);
  private readonly s3Client: S3Client | null = null;
  private readonly bucket: string;

  constructor(configService: ConfigService) {
    const setting = (name: string): string | undefined =>
      configService.get<string>(`S3_ARTIFACTS_${name}`) ||
      configService.get<string>(`S3_${name}`) ||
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
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey } }
          : {}),
        forcePathStyle: configService.get<string>('S3_ARTIFACTS_URL_STYLE') !== 'virtual-host',
      });
    } else {
      this.logger.warn('S3 storage not configured - meeting-room audio relabeling unavailable');
    }
  }

  isEnabled(): boolean {
    return this.s3Client !== null;
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client().send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  /**
   * Stores `chunks` as one object with a multipart upload, holding at most
   * one part in memory. A failed upload is aborted so no parts are left behind.
   */
  async putObjectInParts(
    key: string,
    chunks: AsyncIterable<Buffer>,
    contentType: string,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const client = this.client();
    const target = { Bucket: this.bucket, Key: key };
    const { UploadId } = await client.send(
      new CreateMultipartUploadCommand({ ...target, ContentType: contentType }),
      { abortSignal },
    );
    if (!UploadId) throw new Error('S3 did not start the multipart upload');
    const parts: CompletedPart[] = [];
    const uploadPart = async (body: Buffer): Promise<void> => {
      const PartNumber = parts.length + 1;
      const { ETag } = await client.send(
        new UploadPartCommand({ ...target, UploadId, PartNumber, Body: body }),
        { abortSignal },
      );
      parts.push({ ETag, PartNumber });
    };
    try {
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      for await (const chunk of chunks) {
        pending.push(chunk);
        pendingBytes += chunk.length;
        if (pendingBytes < UPLOAD_PART_BYTES) continue;
        await uploadPart(Buffer.concat(pending, pendingBytes));
        pending = [];
        pendingBytes = 0;
      }
      if (pendingBytes > 0 || parts.length === 0) {
        await uploadPart(Buffer.concat(pending, pendingBytes));
      }
      await client.send(
        new CompleteMultipartUploadCommand({
          ...target,
          UploadId,
          MultipartUpload: { Parts: parts },
        }),
        { abortSignal },
      );
    } catch (error) {
      await client
        .send(new AbortMultipartUploadCommand({ ...target, UploadId }))
        .catch(() => undefined);
      throw error;
    }
  }

  /** A URL anyone holding it can read the object from until it expires. */
  async presignGetUrl(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(this.client(), new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: expiresInSeconds,
    });
  }

  async listObjects(prefix: string): Promise<Array<{ key: string; size: number }>> {
    const objects: Array<{ key: string; size: number }> = [];
    let continuationToken: string | undefined;
    do {
      const page = await this.client().send(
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
    const response = await this.client().send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body) throw new Error('Empty response from S3');
    return Buffer.from(await response.Body.transformToByteArray());
  }

  /** Deletes every object under a prefix; returns how many were deleted. */
  async deletePrefix(prefix: string): Promise<number> {
    const keys = (await this.listObjects(prefix)).map((object) => object.key);
    await Promise.all(
      keys.map((key) =>
        this.client().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })),
      ),
    );
    return keys.length;
  }

  private client(): S3Client {
    if (!this.s3Client) throw new Error('S3 storage not configured');
    return this.s3Client;
  }
}
