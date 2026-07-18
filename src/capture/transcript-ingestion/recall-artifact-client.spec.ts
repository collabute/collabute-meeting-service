import type {
  RecallArtifactDnsResolver,
  RecallArtifactTempSink,
  RecallArtifactTransport,
  RecallArtifactTransportRequest,
} from './recall-artifact-client.types';
import { Readable } from 'node:stream';
import { RecallArtifactClient, RecallArtifactClientError } from './recall-artifact-client';

const SIGNED_URL = 'https://downloads.recall-cdn.example/object?X-Amz-Signature=never-expose-this';

class RecordingTransport implements RecallArtifactTransport {
  readonly requests: RecallArtifactTransportRequest[] = [];

  constructor(
    private readonly respond: (request: RecallArtifactTransportRequest) => Promise<{
      status: number;
      headers: Record<string, string | undefined>;
      json?: unknown;
      body?: AsyncIterable<Uint8Array>;
    }>,
  ) {}

  async request(request: RecallArtifactTransportRequest) {
    this.requests.push(request);
    return this.respond(request);
  }
}

class RecordingSink implements RecallArtifactTempSink {
  readonly chunks: Uint8Array[] = [];
  completed = false;
  aborted = false;

  async write(chunk: Uint8Array): Promise<void> {
    this.chunks.push(chunk);
  }

  async complete(): Promise<void> {
    this.completed = true;
  }

  async abort(): Promise<void> {
    this.aborted = true;
  }
}

function resolver(address = '203.1.1.10'): RecallArtifactDnsResolver {
  return { lookup: async () => [{ address, family: 4 }] };
}

function metadata(downloadUrl = SIGNED_URL) {
  return {
    recordings: [
      {
        id: 'recording-1',
        expires_at: '2026-07-12T00:00:00.000Z',
        media_shortcuts: {
          transcript: {
            id: 'artifact-1',
            recording_id: 'recording-1',
            status: { code: 'done' },
            data: { download_url: downloadUrl },
          },
        },
      },
    ],
  };
}

function client(
  transport: RecallArtifactTransport,
  dns: RecallArtifactDnsResolver = resolver(),
  overrides: Partial<{
    requestTimeoutMs: number;
    maxDownloadBytes: number;
    allowedContentTypes: string[];
    allowedDownloadHosts: string[];
    maxRedirects: number;
  }> = {},
) {
  return new RecallArtifactClient(
    {
      apiOrigin: 'https://us-east-1.recall.ai',
      apiKey: 'recall-secret-key',
      allowedDownloadHosts: ['downloads.recall-cdn.example'],
      requestTimeoutMs: 50,
      maxDownloadBytes: 1024,
      allowedContentTypes: ['application/json', 'application/octet-stream'],
      ...overrides,
    },
    transport,
    dns,
  );
}

const selector = {
  providerAttemptId: 'attempt-1',
  providerArtifactId: 'artifact-1',
  providerRecordingId: 'recording-1',
  kind: 'TRANSCRIPT' as const,
};

async function* chunks(...values: string[]): AsyncIterable<Uint8Array> {
  for (const value of values) yield new TextEncoder().encode(value);
}

describe('RecallArtifactClient', () => {
  it('refreshes metadata and streams a bounded signed artifact without exposing its URL', async () => {
    const transport = new RecordingTransport(async (request) =>
      request.url.startsWith('https://us-east-1.recall.ai/')
        ? { status: 200, headers: { 'content-type': 'application/json' }, json: metadata() }
        : {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': '11' },
            body: chunks('{"ok":true}'),
          },
    );
    const subject = client(transport);
    const sink = new RecordingSink();

    await expect(subject.refreshArtifactMetadata(selector)).resolves.toEqual({
      providerAttemptId: 'attempt-1',
      providerArtifactId: 'artifact-1',
      providerRecordingId: 'recording-1',
      kind: 'TRANSCRIPT',
      status: 'done',
      expiresAt: '2026-07-12T00:00:00.000Z',
    });
    const downloaded = await subject.downloadArtifact(selector, sink);

    expect(downloaded).toMatchObject({
      byteLength: 11,
      contentType: 'application/json',
      contentSha256: '4062edaf750fb8074e7e83e0c9028c94e32468a8b6f1614774328ef045150f93',
    });
    expect(JSON.stringify(downloaded)).not.toContain('X-Amz-Signature');
    expect(sink.completed).toBe(true);
    expect(sink.aborted).toBe(false);
    expect(transport.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          redirect: 'manual',
          headers: expect.objectContaining({ Authorization: 'Token recall-secret-key' }),
          resolvedAddresses: [{ address: '203.1.1.10', family: 4 }],
        }),
        expect.objectContaining({
          redirect: 'manual',
          headers: { Accept: '*/*' },
          resolvedAddresses: [{ address: '203.1.1.10', family: 4 }],
        }),
      ]),
    );
  });

  it('encodes provider identifiers in the pinned metadata path', async () => {
    const transport = new RecordingTransport(async () => ({
      status: 200,
      headers: {},
      json: { recordings: [] },
    }));
    const subject = client(transport);

    await expect(
      subject.refreshArtifactMetadata({ ...selector, providerAttemptId: 'attempt/../../other' }),
    ).rejects.toBeInstanceOf(RecallArtifactClientError);
    expect(transport.requests[0]?.url).toBe(
      'https://us-east-1.recall.ai/api/v1/bot/attempt%2F..%2F..%2Fother/',
    );
  });

  it.each(['127.0.0.1', '10.0.0.1', '169.254.10.1', '::1', 'fd00::1'])(
    'blocks private and special DNS result %s before transport',
    async (address) => {
      const transport = new RecordingTransport(async () => ({ status: 500, headers: {} }));
      const family = address.includes(':') ? 6 : 4;
      const subject = client(transport, {
        lookup: async () => [{ address, family: family as 4 | 6 }],
      });

      await expect(subject.refreshArtifactMetadata(selector)).rejects.toThrow('blocked address');
      expect(transport.requests).toHaveLength(0);
    },
  );

  it.each(['::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe'])(
    'blocks every IPv4-mapped IPv6 private or metadata address %s before transport',
    async (address) => {
      const transport = new RecordingTransport(async () => ({ status: 500, headers: {} }));
      const subject = client(transport, { lookup: async () => [{ address, family: 6 }] });

      await expect(subject.refreshArtifactMetadata(selector)).rejects.toThrow('blocked address');
      expect(transport.requests).toHaveLength(0);
    },
  );

  it('does not classify a public IPv4-mapped IPv6 address as private', async () => {
    const transport = new RecordingTransport(async () => ({ status: 500, headers: {} }));
    const subject = client(transport, {
      lookup: async () => [{ address: '::ffff:8.8.8.8', family: 6 }],
    });

    await expect(subject.refreshArtifactMetadata(selector)).rejects.not.toThrow('blocked address');
    expect(transport.requests).toHaveLength(1);
  });

  it('keeps the outer deadline through a non-cooperative Node response body and destroys it', async () => {
    const stalled = new Readable({ read: () => undefined });
    const transport = new RecordingTransport(async (request) =>
      request.url.includes('recall.ai/api')
        ? { status: 200, headers: {}, json: metadata() }
        : {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: stalled,
            dispose: () => stalled.destroy(),
          },
    );
    const sink = new RecordingSink();
    const subject = client(transport, resolver(), { requestTimeoutMs: 10 });

    await expect(subject.downloadArtifact(selector, sink)).rejects.toThrow(
      /aborted|download failed/,
    );
    expect(stalled.destroyed).toBe(true);
    expect(sink.aborted).toBe(true);
  });

  it('rejects a signed URL outside the explicit allowlist without leaking it', async () => {
    const forbidden = 'https://169.254.169.254/latest/meta-data?token=never-log';
    const transport = new RecordingTransport(async () => ({
      status: 200,
      headers: {},
      json: metadata(forbidden),
    }));
    const subject = client(transport);
    const sink = new RecordingSink();

    await expect(subject.downloadArtifact(selector, sink)).rejects.toThrow('host is not allowed');
    let error: unknown;
    try {
      await subject.downloadArtifact(selector, sink);
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).not.toContain('never-log');
    expect(transport.requests).toHaveLength(2);
    expect(sink.aborted).toBe(true);
  });

  it('validates every manual redirect and never forwards Recall credentials to download hosts', async () => {
    const redirect = 'https://downloads.recall-cdn.example/final?sig=keep-secret';
    const transport = new RecordingTransport(async (request) => {
      if (request.url.startsWith('https://us-east-1.recall.ai/')) {
        return { status: 200, headers: {}, json: metadata() };
      }
      if (request.url.includes('/object')) return { status: 302, headers: { location: redirect } };
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: chunks('{}'),
      };
    });
    const subject = client(transport);

    await expect(subject.downloadArtifact(selector, new RecordingSink())).resolves.toMatchObject({
      byteLength: 2,
    });
    const downloads = transport.requests.filter(
      (request) => !request.url.includes('recall.ai/api'),
    );
    expect(downloads).toHaveLength(2);
    expect(downloads.every((request) => request.headers.Authorization === undefined)).toBe(true);
    expect(downloads.every((request) => request.redirect === 'manual')).toBe(true);
  });

  it('disposes every unread redirect response before following the next URL', async () => {
    const disposeRedirect = jest.fn();
    const transport = new RecordingTransport(async (request) => {
      if (request.url.startsWith('https://us-east-1.recall.ai/')) {
        return { status: 200, headers: {}, json: metadata() };
      }
      if (request.url.includes('/object')) {
        return {
          status: 302,
          headers: { location: 'https://downloads.recall-cdn.example/final' },
          body: new Readable({ read: () => undefined }),
          dispose: disposeRedirect,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: chunks('{}'),
      };
    });

    await expect(
      client(transport).downloadArtifact(selector, new RecordingSink()),
    ).resolves.toMatchObject({
      byteLength: 2,
    });
    expect(disposeRedirect).toHaveBeenCalledTimes(1);
  });

  it('rejects a redirect to an untrusted host before it can be fetched', async () => {
    const transport = new RecordingTransport(async (request) => {
      if (request.url.startsWith('https://us-east-1.recall.ai/')) {
        return { status: 200, headers: {}, json: metadata() };
      }
      return { status: 302, headers: { location: 'https://evil.example/artifact?secret=nope' } };
    });
    const subject = client(transport);

    await expect(subject.downloadArtifact(selector, new RecordingSink())).rejects.toThrow(
      'host is not allowed',
    );
    expect(transport.requests).toHaveLength(2);
  });

  it('enforces content type and declared or streamed byte limits while aborting the sink', async () => {
    const badType = new RecordingTransport(async (request) =>
      request.url.includes('recall.ai/api')
        ? { status: 200, headers: {}, json: metadata() }
        : { status: 200, headers: { 'content-type': 'text/html' }, body: chunks('<html>') },
    );
    const typeSink = new RecordingSink();
    await expect(client(badType).downloadArtifact(selector, typeSink)).rejects.toThrow(
      'content type',
    );
    expect(typeSink.aborted).toBe(true);

    const tooLarge = new RecordingTransport(async (request) =>
      request.url.includes('recall.ai/api')
        ? { status: 200, headers: {}, json: metadata() }
        : {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': '4' },
            body: chunks('{}'),
          },
    );
    const lengthSink = new RecordingSink();
    await expect(
      client(tooLarge, resolver(), { maxDownloadBytes: 3 }).downloadArtifact(selector, lengthSink),
    ).rejects.toThrow('byte limit');
    expect(lengthSink.aborted).toBe(true);

    const streamTooLarge = new RecordingTransport(async (request) =>
      request.url.includes('recall.ai/api')
        ? { status: 200, headers: {}, json: metadata() }
        : {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: chunks('12', '34'),
          },
    );
    const streamSink = new RecordingSink();
    await expect(
      client(streamTooLarge, resolver(), { maxDownloadBytes: 3 }).downloadArtifact(
        selector,
        streamSink,
      ),
    ).rejects.toThrow('byte limit');
    expect(streamSink.chunks).toHaveLength(1);
    expect(streamSink.aborted).toBe(true);
  });

  it('aborts a hung transport on the configured timeout without exposing request details', async () => {
    let signal: AbortSignal | undefined;
    const transport = new RecordingTransport(
      async (request) =>
        new Promise(() => {
          signal = request.signal;
        }),
    );
    const subject = client(transport, resolver(), { requestTimeoutMs: 5 });

    await expect(subject.refreshArtifactMetadata(selector)).rejects.toThrow('timed out');
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    ['https://downloads.recall-cdn.example'],
    ['downloads.recall-cdn.example:443'],
    ['downloads.recall-cdn.example/path'],
  ])('rejects non-hostname download allowlist entry %s', (allowedDownloadHost) => {
    const transport = new RecordingTransport(async () => ({ status: 500, headers: {} }));
    expect(() =>
      client(transport, resolver(), { allowedDownloadHosts: [allowedDownloadHost] }),
    ).toThrow('explicit hostnames');
  });
});
