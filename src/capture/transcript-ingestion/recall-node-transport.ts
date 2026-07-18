import { lookup as lookupDns } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

import type {
  RecallArtifactDnsResolver,
  RecallArtifactResolvedAddress,
  RecallArtifactTransport,
  RecallArtifactTransportRequest,
  RecallArtifactTransportResponse,
} from './recall-artifact-client.types';

const METADATA_LIMIT_BYTES = 1_048_576;

/** Resolves once for validation; the transport below never calls DNS again. */
export class NodeRecallArtifactDnsResolver implements RecallArtifactDnsResolver {
  async lookup(hostname: string): Promise<readonly RecallArtifactResolvedAddress[]> {
    const entries = await lookupDns(hostname, { all: true, verbatim: true });
    return entries
      .filter(
        (entry): entry is typeof entry & { family: 4 | 6 } =>
          entry.family === 4 || entry.family === 6,
      )
      .map((entry) => ({ address: entry.address, family: entry.family }));
  }
}

function headers(input: IncomingHttpHeaders): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join(', ') : value,
    ]),
  );
}

async function readJson(response: AsyncIterable<Uint8Array>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.byteLength;
    if (bytes > METADATA_LIMIT_BYTES)
      throw new Error('Recall artifact metadata exceeds byte limit');
    chunks.push(Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (!body) return undefined;
  return JSON.parse(body) as unknown;
}

async function* responseBody(
  response: AsyncIterable<Uint8Array> & { destroy(error?: Error): void },
): AsyncIterable<Uint8Array> {
  try {
    for await (const chunk of response) yield chunk;
  } finally {
    response.destroy();
  }
}

/**
 * Connection-pinned HTTPS transport. The custom lookup returns only a
 * pre-validated address supplied by RecallArtifactClient, while hostname/SNI
 * stay on the original URL. This avoids both DNS rebinding and TLS hostname
 * weakening. Redirects are deliberately left to the client as manual hops.
 */
export class NodePinnedRecallArtifactTransport implements RecallArtifactTransport {
  async request(request: RecallArtifactTransportRequest): Promise<RecallArtifactTransportResponse> {
    const target = new URL(request.url);
    let lastError: unknown;
    for (const resolved of request.resolvedAddresses) {
      try {
        return await this.requestAddress(target, request, resolved);
      } catch (error) {
        if (request.signal.aborted) throw error;
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Recall artifact request failed');
  }

  private async requestAddress(
    target: URL,
    input: RecallArtifactTransportRequest,
    resolved: RecallArtifactResolvedAddress,
  ): Promise<RecallArtifactTransportResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        callback();
      };
      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: target.hostname,
          port: 443,
          path: `${target.pathname}${target.search}`,
          method: input.method,
          headers: input.headers,
          servername: target.hostname,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          signal: input.signal,
          // Never delegate this callback to system DNS. Returning the vetted
          // address preserves pinning even if the hostname changes in DNS.
          lookup: (_hostname, options, callback) => {
            // Node's HTTPS client may request `all: true` while establishing
            // TLS. Return the corresponding callback shape instead of a
            // scalar address; otherwise Node reads `address` as undefined and
            // aborts the pinned connection before it reaches Recall.
            if (typeof options === 'object' && options?.all) {
              callback(null, [{ address: resolved.address, family: resolved.family }]);
              return;
            }
            callback(null, resolved.address, resolved.family);
          },
        },
        (response) => {
          const result: RecallArtifactTransportResponse = {
            status: response.statusCode ?? 0,
            headers: headers(response.headers),
          };
          const isMetadata = input.headers.Accept === 'application/json';
          if (!isMetadata) {
            finish(() =>
              resolve({
                ...result,
                body: responseBody(response),
                dispose: () => response.destroy(),
              }),
            );
            return;
          }
          void readJson(response)
            .then((json) => finish(() => resolve({ ...result, json })))
            .catch((error: unknown) => finish(() => reject(error)));
        },
      );
      req.once('error', (error) => finish(() => reject(error)));
      req.end();
    });
  }
}
