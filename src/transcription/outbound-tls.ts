import { createRequire } from 'node:module';
import tls from 'node:tls';
import WebSocket from 'ws';

const loadWs = createRequire(__filename);

interface OutboundSocketOptions {
  headers?: Record<string, string>;
  ecdhCurve?: string;
  rejectUnauthorized?: boolean;
}

/**
 * TLS 1.3 groups for outbound transcription sockets.
 * X25519MLKEM768 is offered first. The classical groups stay so a peer
 * that does not accept the hybrid can still finish the handshake.
 */
export const OUTBOUND_TLS_GROUPS = 'X25519MLKEM768:X25519:P-256:P-384';

let groupsAccepted = false;

function assertOutboundTlsGroups(): void {
  if (groupsAccepted) return;
  tls.createSecureContext({ ecdhCurve: OUTBOUND_TLS_GROUPS });
  groupsAccepted = true;
}

/** Node's TLS group list (`ecdhCurve` → SSL_CTX_set1_curves_list). */
export function outboundWebSocketOptions(options?: OutboundSocketOptions): OutboundSocketOptions {
  assertOutboundTlsGroups();
  return { ...options, ecdhCurve: OUTBOUND_TLS_GROUPS };
}

/**
 * Deepgram's SDK constructs `ws.WebSocket` and only forwards headers.
 * Point that constructor at one that sets the same group list.
 */
export function installDeepgramWebSocketGroups(): void {
  const wsModule = loadWs('ws') as { WebSocket: typeof WebSocket };
  if (wsModule.WebSocket === WebSocketWithOutboundTlsGroups) return;
  assertOutboundTlsGroups();
  wsModule.WebSocket = WebSocketWithOutboundTlsGroups as unknown as typeof WebSocket;
}

class WebSocketWithOutboundTlsGroups extends WebSocket {
  constructor(
    address: string | URL,
    protocols?: string | string[] | OutboundSocketOptions,
    options?: OutboundSocketOptions,
  ) {
    if (isClientOptions(protocols)) {
      super(address, outboundWebSocketOptions(protocols));
      return;
    }
    super(address, protocols, outboundWebSocketOptions(options));
  }
}

function isClientOptions(
  value: string | string[] | OutboundSocketOptions | undefined,
): value is OutboundSocketOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
