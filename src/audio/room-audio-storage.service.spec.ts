import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import { RoomAudioStorageService } from './room-audio-storage.service';

const MIB = 1024 * 1024;

function setup() {
  const config = {
    get: (name: string) =>
      ({ S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'files' })[name] as string | undefined,
  } as unknown as ConfigService;
  const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (command) => {
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'up-1' };
    if (command instanceof UploadPartCommand) {
      return { ETag: `etag-${command.input.PartNumber}` };
    }
    return {};
  });
  return { storage: new RoomAudioStorageService(config), send };
}

async function* pieces(count: number, bytes: number): AsyncGenerator<Buffer> {
  for (let index = 0; index < count; index++) yield Buffer.alloc(bytes);
}

describe('RoomAudioStorageService.putObjectInParts', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uploads 8 MiB parts as the chunks arrive, then the rest, and completes the upload', async () => {
    const { storage, send } = setup();
    const signal = new AbortController().signal;

    await storage.putObjectInParts(
      'room-audio/m1/recording.wav',
      pieces(11, MIB),
      'audio/wav',
      signal,
    );

    const commands = send.mock.calls.map(([command]) => command);
    expect(commands[0]).toBeInstanceOf(CreateMultipartUploadCommand);
    expect(commands[0]!.input).toMatchObject({
      Bucket: 'files',
      Key: 'room-audio/m1/recording.wav',
      ContentType: 'audio/wav',
    });
    const parts = commands.filter((command) => command instanceof UploadPartCommand);
    expect(
      parts.map((part) => [part.input.PartNumber, (part.input.Body as Buffer).length]),
    ).toEqual([
      [1, 8 * MIB],
      [2, 3 * MIB],
    ]);
    const complete = commands.at(-1)!;
    expect(complete).toBeInstanceOf(CompleteMultipartUploadCommand);
    expect(complete.input).toMatchObject({
      UploadId: 'up-1',
      MultipartUpload: {
        Parts: [
          { ETag: 'etag-1', PartNumber: 1 },
          { ETag: 'etag-2', PartNumber: 2 },
        ],
      },
    });
    expect(send.mock.calls.every(([, options]) => options?.abortSignal === signal)).toBe(true);
  });

  it('aborts the multipart upload when a part fails', async () => {
    const { storage, send } = setup();
    const create = send.getMockImplementation()!;
    send.mockImplementation(async (command, ...rest) => {
      if (command instanceof UploadPartCommand) throw new Error('S3 down');
      return create(command, ...rest);
    });

    await expect(
      storage.putObjectInParts('room-audio/m1/recording.wav', pieces(1, 10), 'audio/wav'),
    ).rejects.toThrow('S3 down');

    const last = send.mock.calls.at(-1)![0];
    expect(last).toBeInstanceOf(AbortMultipartUploadCommand);
    expect(last.input).toMatchObject({ Key: 'room-audio/m1/recording.wav', UploadId: 'up-1' });
  });
});
