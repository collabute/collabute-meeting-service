import { randomUUID } from 'node:crypto';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RecallArtifactTempSink } from './recall-artifact-client.types';

/** JSON.parse necessarily creates a few copies; cap them to a safe hard limit. */
export const MAX_SAFE_TRANSCRIPT_TEMP_BYTES = 1_048_576;

/**
 * A quota-enforced, process-private temp sink. Its path is intentionally never
 * exposed to callers or logs; cleanup happens on every terminal path.
 */
export class SecureTempTranscriptSink implements RecallArtifactTempSink {
  private directory: string | null = null;
  private file: string | null = null;
  private handle: Awaited<ReturnType<typeof open>> | null = null;
  private bytes = 0;
  private closed = false;

  private constructor(private readonly maxBytes: number) {}

  static async create(maxBytes: number): Promise<SecureTempTranscriptSink> {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > MAX_SAFE_TRANSCRIPT_TEMP_BYTES
    ) {
      throw new Error('Transcript temporary sink quota is invalid');
    }
    const sink = new SecureTempTranscriptSink(maxBytes);
    sink.directory = await mkdtemp(join(tmpdir(), 'collabute-recall-'));
    sink.file = join(sink.directory, randomUUID());
    sink.handle = await open(sink.file, 'wx', 0o600);
    return sink;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.closed || !this.handle) throw new Error('Transcript temporary sink is closed');
    if (chunk.byteLength > this.maxBytes - this.bytes) {
      throw new Error('Transcript temporary sink exceeds byte quota');
    }
    this.bytes += chunk.byteLength;
    await this.handle.write(chunk);
  }

  async complete(): Promise<void> {
    if (this.closed) return;
    await this.handle?.sync();
    await this.close();
  }

  async readUtf8(): Promise<string> {
    if (!this.file || !this.closed) throw new Error('Transcript temporary sink is not complete');
    return (await readFile(this.file)).toString('utf8');
  }

  async abort(): Promise<void> {
    await this.dispose();
  }

  async dispose(): Promise<void> {
    await this.close();
    if (this.directory) {
      const directory = this.directory;
      this.directory = null;
      this.file = null;
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const handle = this.handle;
    this.handle = null;
    await handle?.close();
  }
}
