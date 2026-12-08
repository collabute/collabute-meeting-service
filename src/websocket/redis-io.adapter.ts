import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

export const WS_ADAPTER_KEY = 'collabute:meeting-service:ws';
export const WS_ADAPTER_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Largest message a client may send (socket.io's default is 1 MB). A Mac
 * screenshot comes back in one `mac-control:call` ack as base64.
 */
export const WS_MAX_HTTP_BUFFER_SIZE = 8 * 1024 * 1024;

/** The server options with room for a screenshot ack; a larger configured limit is kept. */
export function withWsBufferSize(options?: ServerOptions): Partial<ServerOptions> {
  return {
    ...options,
    maxHttpBufferSize: Math.max(options?.maxHttpBufferSize ?? 0, WS_MAX_HTTP_BUFFER_SIZE),
  };
}

export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private readonly adapterConstructor: ReturnType<typeof createAdapter>;

  constructor(
    app: INestApplicationContext,
    private readonly pubClient: Redis,
    private readonly subClient: Redis,
  ) {
    super(app);
    for (const client of [pubClient, subClient]) {
      client.on('error', (error: Error) => {
        this.logger.error(`WebSocket Redis adapter connection error: ${error.message}`);
      });
    }
    this.guardPublish(pubClient);
    this.adapterConstructor = createAdapter(pubClient, subClient, {
      key: WS_ADAPTER_KEY,
      requestsTimeout: WS_ADAPTER_REQUEST_TIMEOUT_MS,
    });
  }

  createIOServer(port: number, options?: ServerOptions): Server {
    const server = super.createIOServer(port, withWsBufferSize(options)) as Server;
    server.adapter(this.adapterConstructor);
    return server;
  }

  async dispose(): Promise<void> {
    await super.dispose();
    await Promise.all(
      [this.pubClient, this.subClient].map(async (client) => {
        try {
          await client.quit();
        } catch {
          client.disconnect();
        }
      }),
    );
  }

  private guardPublish(client: Redis): void {
    const publish = client.publish.bind(client) as (
      channel: string | Buffer,
      message: string | Buffer,
    ) => Promise<number>;
    client.publish = ((channel: string | Buffer, message: string | Buffer) =>
      publish(channel, message).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.error(`WebSocket Redis adapter publish failed: ${reason}`);
        return 0;
      })) as Redis['publish'];
  }
}
