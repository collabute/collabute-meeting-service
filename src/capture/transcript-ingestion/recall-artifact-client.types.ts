/**
 * The transport is deliberately responsible for connection pinning. A caller
 * must connect only to one of `resolvedAddresses`; resolving again inside the
 * transport would reintroduce a DNS-rebinding window.
 */
export interface RecallArtifactTransport {
  request(request: RecallArtifactTransportRequest): Promise<RecallArtifactTransportResponse>;
}

export interface RecallArtifactTransportRequest {
  readonly method: 'GET';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly redirect: 'manual';
  readonly resolvedAddresses: readonly RecallArtifactResolvedAddress[];
}

export interface RecallArtifactTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Parsed JSON is used for Recall's authenticated metadata endpoint only. */
  readonly json?: unknown;
  /** Raw bytes are used for signed artifact downloads only. */
  readonly body?: AsyncIterable<Uint8Array>;
  /** Releases an unread or aborted response body and its underlying socket. */
  readonly dispose?: () => void;
}

export interface RecallArtifactResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface RecallArtifactDnsResolver {
  lookup(hostname: string): Promise<readonly RecallArtifactResolvedAddress[]>;
}

/** A caller-owned temporary sink. The client never chooses a filesystem path. */
export interface RecallArtifactTempSink {
  write(chunk: Uint8Array): Promise<void>;
  complete(): Promise<void>;
  abort(): Promise<void>;
}

export type RecallArtifactKind =
  | 'TRANSCRIPT'
  | 'AUDIO_MIXED'
  | 'VIDEO_MIXED'
  | 'PARTICIPANT_EVENTS';

export interface RecallArtifactSelector {
  readonly providerAttemptId: string;
  readonly providerArtifactId: string;
  readonly providerRecordingId?: string;
  readonly kind: RecallArtifactKind;
}

export interface RecallArtifactMetadata {
  readonly providerAttemptId: string;
  readonly providerArtifactId: string;
  readonly providerRecordingId: string;
  readonly kind: RecallArtifactKind;
  readonly status: string;
  readonly expiresAt?: string;
}

export interface RecallDownloadedArtifact extends RecallArtifactMetadata {
  readonly byteLength: number;
  readonly contentSha256: string;
  readonly contentType: string;
}

export interface RecallArtifactClientConfig {
  /** One of Recall's known regional API origins, without a trailing slash. */
  readonly apiOrigin: string;
  readonly apiKey: string;
  /** Exact hostnames permitted for Recall-issued signed artifact URLs. */
  readonly allowedDownloadHosts: readonly string[];
  readonly requestTimeoutMs: number;
  readonly maxDownloadBytes: number;
  readonly allowedContentTypes: readonly string[];
  readonly maxRedirects?: number;
}
