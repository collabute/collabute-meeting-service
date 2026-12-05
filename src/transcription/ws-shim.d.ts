// Minimal ambient shim for the `ws` package.
// Avoids requiring `@types/ws` as a dev dependency — we only use a small
// subset of the API in xai-realtime-transcription.service.ts.
//
// Replace with `@types/ws` if broader WebSocket use is added elsewhere.

declare module 'ws' {
  namespace WebSocket {
    type RawData = Buffer | ArrayBuffer | Buffer[];

    interface WebSocketServerOptions {
      port: number;
    }

    class WebSocketServer {
      constructor(options: WebSocketServerOptions);
      on(event: 'listening', listener: () => void): this;
      on(event: 'connection', listener: (socket: WebSocket) => void): this;
      address(): { port: number } | string | null;
      close(callback?: (error?: Error) => void): void;
    }
  }

  interface ClientOptions {
    headers?: Record<string, string>;
    /** TLS groups, colon-separated. Node applies this with SSL_CTX_set1_curves_list. */
    ecdhCurve?: string;
    rejectUnauthorized?: boolean;
  }

  class WebSocket {
    static readonly CONNECTING: 0;
    static readonly OPEN: 1;
    static readonly CLOSING: 2;
    static readonly CLOSED: 3;

    readonly readyState: 0 | 1 | 2 | 3;

    constructor(address: string | URL, options?: ClientOptions);
    constructor(address: string | URL, protocols?: string | string[], options?: ClientOptions);

    on(event: 'open', listener: () => void): this;
    on(event: 'message', listener: (data: WebSocket.RawData, isBinary: boolean) => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this;

    send(data: string | Buffer | ArrayBuffer | ArrayBufferView): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
  }

  export = WebSocket;
}
