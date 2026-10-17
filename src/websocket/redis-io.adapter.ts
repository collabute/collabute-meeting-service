import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

export const WS_ADAPTER_KEY = 'collabute:meeting-service:ws';
export const WS_ADAPTER_REQUEST_TIMEOUT_MS = 5_000;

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
    const server = super.createIOServer(port, options) as Server;
    server.adapter(this.adapterConstructor);
    return server;
  }

  async close(server: Server): Promise<void> {
    await super.close(server);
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
