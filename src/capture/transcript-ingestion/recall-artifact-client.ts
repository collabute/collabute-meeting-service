import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import type {
  RecallArtifactClientConfig,
  RecallArtifactDnsResolver,
  RecallArtifactKind,
  RecallArtifactMetadata,
  RecallArtifactResolvedAddress,
  RecallArtifactSelector,
  RecallArtifactTempSink,
  RecallArtifactTransport,
  RecallArtifactTransportResponse,
  RecallDownloadedArtifact,
} from './recall-artifact-client.types';

const RECALL_API_ORIGINS = new Set([
  'https://us-east-1.recall.ai',
  'https://us-west-2.recall.ai',
  'https://eu-central-1.recall.ai',
  'https://ap-northeast-1.recall.ai',
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

interface ResolvedArtifact extends RecallArtifactMetadata {
  readonly downloadUrl: string;
}

/** Errors intentionally contain no remote URL, signed URL, or response body. */
export class RecallArtifactClientError extends Error {}

function nonEmptyCanonicalId(value: string, field: string): string {
  if (!value || value !== value.trim() || value.length > 255) {
    throw new RecallArtifactClientError(`Recall ${field} must be a canonical non-empty string`);
  }
  return value;
}

function optionalTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function header(response: RecallArtifactTransportResponse, name: string): string | undefined {
  const target = name.toLowerCase();
  return Object.entries(response.headers).find(([key]) => key.toLowerCase() === target)?.[1];
}

function normalizedContentType(value: string | undefined): string | undefined {
  const type = value?.split(';', 1)[0]?.trim().toLowerCase();
  return type || undefined;
}

function boundedContentLength(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function shortcutKeys(kind: RecallArtifactKind): readonly string[] {
  switch (kind) {
    case 'TRANSCRIPT':
      return ['transcript'];
    case 'AUDIO_MIXED':
      return ['audio_mixed', 'audio_mixed_mp3'];
    case 'VIDEO_MIXED':
      return ['video_mixed', 'video_mixed_mp4'];
    case 'PARTICIPANT_EVENTS':
      return ['participant_events'];
  }
}

function isBlockedIpv4(address: string): boolean {
  if (isIP(address) === 4) {
    const parts = address.split('.').map(Number);
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||
      a >= 224
    );
  }
  return true;
}

/** Parses all RFC4291 IPv4-mapped spellings, including hex hextets. */
function mappedIpv4(address: string): string | null {
  const normalized = address.toLowerCase().split('%', 1)[0];
  if (!normalized || !normalized.includes(':')) return null;
  const split = normalized.split('::');
  if (split.length > 2) return null;
  const left = split[0] ? split[0].split(':').filter(Boolean) : [];
  const right = split.length === 2 && split[1] ? split[1].split(':').filter(Boolean) : [];
  const parts = [...left, ...right];
  if (parts.at(-1)?.includes('.')) {
    const ipv4 = parts.pop();
    if (!ipv4 || isIP(ipv4) !== 4) return null;
    const octets = ipv4.split('.').map(Number);
    parts.push(((octets[0] << 8) | octets[1]).toString(16));
    parts.push(((octets[2] << 8) | octets[3]).toString(16));
  }
  const expanded =
    split.length === 2
      ? [
          ...parts.slice(0, left.length),
          ...Array(8 - parts.length).fill('0'),
          ...parts.slice(left.length),
        ]
      : parts;
  if (expanded.length !== 8 || expanded.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const values = expanded.map((part) => Number.parseInt(part, 16));
  if (!values.slice(0, 5).every((part) => part === 0) || values[5] !== 0xffff) return null;
  return [values[6] >> 8, values[6] & 0xff, values[7] >> 8, values[7] & 0xff].join('.');
}

function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family !== 6) return true;
  const normalized = address.toLowerCase();
  const mapped = mappedIpv4(normalized);
  if (mapped) return isBlockedIpv4(mapped);
  const first = Number.parseInt(normalized.split(':').find(Boolean) ?? '0', 16);
  return (
    normalized === '::' ||
    normalized === '::1' ||
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00 ||
    normalized.startsWith('2001:db8:')
  );
}

function hostname(value: string): string {
  return value.toLowerCase().replace(/\.$/, '');
}

function isExplicitHostname(value: string): boolean {
  if (!value || value.length > 253) return false;
  return value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

/**
 * Refreshes Recall metadata and downloads a selected artifact without ever
 * surfacing the provider-issued signed URL outside this boundary.
 */
export class RecallArtifactClient {
  private readonly apiOrigin: URL;
  private readonly downloadHosts: ReadonlySet<string>;
  private readonly contentTypes: ReadonlySet<string>;
  private readonly maxRedirects: number;

  constructor(
    private readonly config: RecallArtifactClientConfig,
    private readonly transport: RecallArtifactTransport,
    private readonly dns: RecallArtifactDnsResolver,
  ) {
    if (!RECALL_API_ORIGINS.has(config.apiOrigin)) {
      throw new RecallArtifactClientError(
        'Recall API origin must be a supported pinned regional origin',
      );
    }
    this.apiOrigin = new URL(config.apiOrigin);
    if (!config.apiKey.trim()) throw new RecallArtifactClientError('Recall API key is required');
    if (!Number.isSafeInteger(config.requestTimeoutMs) || config.requestTimeoutMs <= 0) {
      throw new RecallArtifactClientError(
        'Recall artifact request timeout must be a positive integer',
      );
    }
    if (!Number.isSafeInteger(config.maxDownloadBytes) || config.maxDownloadBytes <= 0) {
      throw new RecallArtifactClientError('Recall artifact byte limit must be a positive integer');
    }
    this.downloadHosts = new Set(config.allowedDownloadHosts.map(hostname));
    if (
      !this.downloadHosts.size ||
      [...this.downloadHosts].some((value) => !isExplicitHostname(value))
    ) {
      throw new RecallArtifactClientError(
        'Recall signed download hosts must be explicit hostnames',
      );
    }
    this.contentTypes = new Set(config.allowedContentTypes.map((value) => value.toLowerCase()));
    if (!this.contentTypes.size) {
      throw new RecallArtifactClientError(
        'Recall artifact content types must be explicitly allowlisted',
      );
    }
    this.maxRedirects = config.maxRedirects ?? 2;
    if (
      !Number.isSafeInteger(this.maxRedirects) ||
      this.maxRedirects < 0 ||
      this.maxRedirects > MAX_REDIRECTS
    ) {
      throw new RecallArtifactClientError(
        `Recall artifact redirects must be between 0 and ${MAX_REDIRECTS}`,
      );
    }
  }

  async refreshArtifactMetadata(
    selector: RecallArtifactSelector,
    signal?: AbortSignal,
  ): Promise<RecallArtifactMetadata> {
    const artifact = await this.resolveArtifact(selector, signal);
    const { downloadUrl: _downloadUrl, ...metadata } = artifact;
    return metadata;
  }

  async downloadArtifact(
    selector: RecallArtifactSelector,
    sink: RecallArtifactTempSink,
    signal?: AbortSignal,
  ): Promise<RecallDownloadedArtifact> {
    const bounded = this.boundedSignal(signal);
    let completed = false;
    let disposeResponse: (() => void) | undefined;
    const abortResponse = () => disposeResponse?.();
    try {
      const artifact = await this.resolveArtifact(selector, bounded.signal);
      const response = await this.followValidatedDownloadRedirects(
        artifact.downloadUrl,
        bounded.signal,
      );
      disposeResponse = response.dispose;
      bounded.signal.addEventListener('abort', abortResponse, { once: true });
      if (response.status < 200 || response.status >= 300) {
        throw new RecallArtifactClientError('Recall artifact download failed');
      }
      const contentType = normalizedContentType(header(response, 'content-type'));
      if (!contentType || !this.contentTypes.has(contentType)) {
        throw new RecallArtifactClientError('Recall artifact content type is not allowed');
      }
      const declaredBytes = boundedContentLength(header(response, 'content-length'));
      if (declaredBytes !== undefined && declaredBytes > this.config.maxDownloadBytes) {
        throw new RecallArtifactClientError('Recall artifact exceeds the configured byte limit');
      }
      if (!response.body)
        throw new RecallArtifactClientError('Recall artifact download has no response body');

      const hash = createHash('sha256');
      let byteLength = 0;
      const iterator = response.body[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await this.nextChunk(iterator, bounded.signal);
          if (next.done) break;
          const chunk = next.value;
          if (bounded.signal.aborted) {
            throw new RecallArtifactClientError('Recall artifact operation was aborted');
          }
          if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) continue;
          if (chunk.byteLength > this.config.maxDownloadBytes - byteLength) {
            throw new RecallArtifactClientError(
              'Recall artifact exceeds the configured byte limit',
            );
          }
          byteLength += chunk.byteLength;
          hash.update(chunk);
          await sink.write(chunk);
        }
      } finally {
        await iterator.return?.();
      }
      await sink.complete();
      completed = true;
      const { downloadUrl: _downloadUrl, ...metadata } = artifact;
      return {
        ...metadata,
        byteLength,
        contentSha256: hash.digest('hex'),
        contentType,
      };
    } catch (error) {
      if (!completed) {
        try {
          await sink.abort();
        } catch {
          // Preserve the safe client error rather than a caller-supplied sink error.
        }
      }
      if (error instanceof RecallArtifactClientError) throw error;
      throw new RecallArtifactClientError('Recall artifact download failed');
    } finally {
      bounded.signal.removeEventListener('abort', abortResponse);
      disposeResponse?.();
      bounded.dispose();
    }
  }

  private boundedSignal(external?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController();
    const abort = () => controller.abort();
    external?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    return {
      signal: controller.signal,
      dispose: () => {
        clearTimeout(timeout);
        external?.removeEventListener('abort', abort);
      },
    };
  }

  private async nextChunk(
    iterator: AsyncIterator<Uint8Array>,
    signal: AbortSignal,
  ): Promise<IteratorResult<Uint8Array>> {
    if (signal.aborted)
      throw new RecallArtifactClientError('Recall artifact operation was aborted');
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          abort = () =>
            reject(new RecallArtifactClientError('Recall artifact operation was aborted'));
          signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      if (signal.aborted) await iterator.return?.();
    }
  }

  private async resolveArtifact(
    selector: RecallArtifactSelector,
    signal?: AbortSignal,
  ): Promise<ResolvedArtifact> {
    const providerAttemptId = nonEmptyCanonicalId(
      selector.providerAttemptId,
      'provider attempt id',
    );
    const providerArtifactId = nonEmptyCanonicalId(
      selector.providerArtifactId,
      'provider artifact id',
    );
    const providerRecordingId = selector.providerRecordingId
      ? nonEmptyCanonicalId(selector.providerRecordingId, 'provider recording id')
      : undefined;
    const metadataUrl = new URL(
      `/api/v1/bot/${encodeURIComponent(providerAttemptId)}/`,
      this.apiOrigin,
    );
    const response = await this.requestValidated(metadataUrl, true, signal);
    if (response.status < 200 || response.status >= 300 || !response.json) {
      throw new RecallArtifactClientError('Recall artifact metadata refresh failed');
    }
    const body = response.json;
    if (
      !body ||
      typeof body !== 'object' ||
      !Array.isArray((body as { recordings?: unknown }).recordings)
    ) {
      throw new RecallArtifactClientError('Recall artifact metadata response is invalid');
    }
    for (const recordingValue of (body as { recordings: unknown[] }).recordings) {
      if (!recordingValue || typeof recordingValue !== 'object') continue;
      const recording = recordingValue as {
        id?: unknown;
        expires_at?: unknown;
        media_shortcuts?: unknown;
      };
      const recordingId = typeof recording.id === 'string' ? recording.id : undefined;
      if (!recordingId || (providerRecordingId && recordingId !== providerRecordingId)) continue;
      if (!recording.media_shortcuts || typeof recording.media_shortcuts !== 'object') continue;
      const shortcuts = recording.media_shortcuts as Record<string, unknown>;
      for (const key of shortcutKeys(selector.kind)) {
        const shortcut = shortcuts[key];
        if (!shortcut || typeof shortcut !== 'object') continue;
        const value = shortcut as {
          id?: unknown;
          recording_id?: unknown;
          expires_at?: unknown;
          status?: { code?: unknown };
          data?: { download_url?: unknown } | null;
        };
        if (value.id !== providerArtifactId || typeof value.data?.download_url !== 'string')
          continue;
        const artifactRecordingId =
          typeof value.recording_id === 'string' ? value.recording_id : recordingId;
        if (providerRecordingId && artifactRecordingId !== providerRecordingId) continue;
        const status = typeof value.status?.code === 'string' ? value.status.code : 'unknown';
        return {
          providerAttemptId,
          providerArtifactId,
          providerRecordingId: artifactRecordingId,
          kind: selector.kind,
          status,
          ...(optionalTimestamp(value.expires_at ?? recording.expires_at)
            ? { expiresAt: optionalTimestamp(value.expires_at ?? recording.expires_at) }
            : {}),
          downloadUrl: value.data.download_url,
        };
      }
    }
    throw new RecallArtifactClientError('Recall artifact was not found in refreshed metadata');
  }

  private async followValidatedDownloadRedirects(
    downloadUrl: string,
    signal?: AbortSignal,
  ): Promise<RecallArtifactTransportResponse> {
    let target = new URL(downloadUrl);
    for (let redirects = 0; ; redirects += 1) {
      const response = await this.requestValidated(target, false, signal);
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      // Redirect bodies are deliberately never consumed. Release their socket
      // before resolving the next signed URL hop.
      response.dispose?.();
      if (redirects >= this.maxRedirects) {
        throw new RecallArtifactClientError('Recall artifact download exceeded redirect limit');
      }
      const location = header(response, 'location');
      if (!location) throw new RecallArtifactClientError('Recall artifact redirect is invalid');
      try {
        target = new URL(location, target);
      } catch {
        throw new RecallArtifactClientError('Recall artifact redirect is invalid');
      }
    }
  }

  private async requestValidated(
    url: URL,
    authenticated: boolean,
    externalSignal?: AbortSignal,
  ): Promise<RecallArtifactTransportResponse> {
    if (externalSignal?.aborted) {
      throw new RecallArtifactClientError('Recall artifact operation was aborted');
    }
    const addresses = await this.validateAndResolve(url, authenticated);
    if (externalSignal?.aborted) {
      throw new RecallArtifactClientError('Recall artifact operation was aborted');
    }
    const controller = new AbortController();
    const abortExternal = () => controller.abort();
    externalSignal?.addEventListener('abort', abortExternal, { once: true });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.transport.request({
          method: 'GET',
          url: url.toString(),
          headers: authenticated
            ? { Authorization: `Token ${this.config.apiKey}`, Accept: 'application/json' }
            : { Accept: '*/*' },
          signal: controller.signal,
          redirect: 'manual',
          resolvedAddresses: addresses,
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            reject(new RecallArtifactClientError('Recall artifact request timed out'));
          }, this.config.requestTimeoutMs);
        }),
      ]);
      return result;
    } catch (error) {
      if (error instanceof RecallArtifactClientError) throw error;
      throw new RecallArtifactClientError('Recall artifact request failed');
    } finally {
      if (timeout) clearTimeout(timeout);
      externalSignal?.removeEventListener('abort', abortExternal);
    }
  }

  private async validateAndResolve(
    url: URL,
    authenticated: boolean,
  ): Promise<readonly RecallArtifactResolvedAddress[]> {
    if (url.protocol !== 'https:' || url.username || url.password || url.port) {
      throw new RecallArtifactClientError(
        'Recall artifact URL must be HTTPS without credentials or a custom port',
      );
    }
    const allowed = authenticated
      ? url.origin === this.apiOrigin.origin
      : this.downloadHosts.has(hostname(url.hostname));
    if (!allowed) throw new RecallArtifactClientError('Recall artifact URL host is not allowed');
    let addresses: readonly RecallArtifactResolvedAddress[];
    try {
      addresses = await this.dns.lookup(url.hostname);
    } catch {
      throw new RecallArtifactClientError('Recall artifact URL could not be resolved');
    }
    if (
      !addresses.length ||
      addresses.some(
        (entry) =>
          (entry.family !== 4 && entry.family !== 6) ||
          isIP(entry.address) !== entry.family ||
          isBlockedAddress(entry.address),
      )
    ) {
      throw new RecallArtifactClientError('Recall artifact URL resolved to a blocked address');
    }
    return addresses;
  }
}
