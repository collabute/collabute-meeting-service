import { access } from 'node:fs/promises';

import { SecureTempTranscriptSink } from './secure-temp-transcript-sink';

describe('SecureTempTranscriptSink', () => {
  it('enforces its quota and removes process-private temporary state on disposal', async () => {
    const sink = await SecureTempTranscriptSink.create(4);
    const directory = (sink as unknown as { directory: string }).directory;
    await sink.write(Buffer.from('test'));
    await expect(sink.write(Buffer.from('x'))).rejects.toThrow(/quota/);
    await sink.complete();
    await expect(sink.readUtf8()).resolves.toBe('test');
    await sink.dispose();
    await expect(access(directory)).rejects.toThrow();
  });

  it('does not leave a partial artifact after abort', async () => {
    const sink = await SecureTempTranscriptSink.create(32);
    const directory = (sink as unknown as { directory: string }).directory;
    await sink.write(Buffer.from('partial'));
    await sink.abort();
    await expect(access(directory)).rejects.toThrow();
  });

  it('rejects a memory-unsafe temporary artifact quota before creating a file', async () => {
    await expect(SecureTempTranscriptSink.create(1_048_577)).rejects.toThrow(/quota/);
  });
});
