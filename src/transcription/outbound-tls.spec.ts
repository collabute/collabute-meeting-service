import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import {
  installDeepgramWebSocketGroups,
  OUTBOUND_TLS_GROUPS,
  outboundWebSocketOptions,
} from './outbound-tls';

const loadWs = createRequire(__filename);

function testCertificate(): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-tls-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(join(dir, 'key.pem')),
    cert: readFileSync(join(dir, 'cert.pem')),
  };
}

function negotiatedGroup(
  serverGroups: string,
  clientGroups: string,
  material: { key: Buffer; cert: Buffer },
): Promise<{ type?: string; name?: string }> {
  const server = tls.createServer(
    { key: material.key, cert: material.cert, ecdhCurve: serverGroups },
    (socket) => {
      socket.end();
    },
  );

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('TLS test server did not bind a port'));
        return;
      }
      const socket = tls.connect(
        {
          port: address.port,
          host: '127.0.0.1',
          servername: 'localhost',
          rejectUnauthorized: false,
          ecdhCurve: clientGroups,
        },
        () => {
          const info = socket.getEphemeralKeyInfo() as { type?: string; name?: string };
          socket.end();
          server.close(() => resolve(info));
        },
      );
      socket.on('error', (error) => {
        server.close(() => reject(error));
      });
    });
  });
}

describe('outbound transcription TLS groups', () => {
  const material = testCertificate();

  it('prefers the hybrid group and keeps the classical groups', () => {
    expect(OUTBOUND_TLS_GROUPS).toBe('X25519MLKEM768:X25519:P-256:P-384');
    expect(outboundWebSocketOptions({ headers: { Authorization: 'Bearer test' } })).toEqual({
      headers: { Authorization: 'Bearer test' },
      ecdhCurve: OUTBOUND_TLS_GROUPS,
    });
    expect(() => tls.createSecureContext({ ecdhCurve: OUTBOUND_TLS_GROUPS })).not.toThrow();
  });

  it('negotiates X25519MLKEM768 when the peer accepts it', async () => {
    const info = await negotiatedGroup(OUTBOUND_TLS_GROUPS, OUTBOUND_TLS_GROUPS, material);
    if (info.type === 'TLSGroup') {
      expect(info.name).toBe('X25519MLKEM768');
      return;
    }
    // Node 22 reports a hybrid group as an empty ephemeral-key object.
    expect(info).toEqual({});
  });

  it('falls back to each classical group the peer requires', async () => {
    await expect(negotiatedGroup('X25519', OUTBOUND_TLS_GROUPS, material)).resolves.toMatchObject({
      name: 'X25519',
    });
    await expect(negotiatedGroup('P-256', OUTBOUND_TLS_GROUPS, material)).resolves.toMatchObject({
      name: 'prime256v1',
    });
    await expect(negotiatedGroup('P-384', OUTBOUND_TLS_GROUPS, material)).resolves.toMatchObject({
      name: 'secp384r1',
    });
  });

  it('sets that group list on the WebSocket constructor Deepgram uses', async () => {
    installDeepgramWebSocketGroups();
    const original = tls.connect;
    const curves: Array<string | undefined> = [];
    tls.connect = ((options: tls.ConnectionOptions = {}) => {
      curves.push(options.ecdhCurve);
      const connect = original as (options: tls.ConnectionOptions) => tls.TLSSocket;
      const socket = connect({ ...options, host: '127.0.0.1', port: 1 });
      socket.on('error', () => undefined);
      return socket;
    }) as typeof tls.connect;

    try {
      const Client = (
        loadWs('ws') as {
          WebSocket: new (...args: unknown[]) => {
            on: (event: 'error', listener: () => void) => void;
            terminate: () => void;
          };
        }
      ).WebSocket;
      const socket = new Client('wss://127.0.0.1/v1/listen', [], {
        headers: { Authorization: 'Token test' },
        rejectUnauthorized: false,
      });
      socket.on('error', () => undefined);
      expect(curves[0]).toBe(OUTBOUND_TLS_GROUPS);
      socket.terminate();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      tls.connect = original;
    }
  });
});
