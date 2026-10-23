import { Injectable, Logger } from "@nestjs/common";
import type { Namespace } from "socket.io";
import { RedisService } from "../../redis";
import type { ClientToolCallStreamEvent } from "./client-tool.types";

/** Server → extension: run this browser tool. */
export const BROWSER_EXTENSION_CALL_EVENT = "browser:call";
/** Extension → server: the result of a browser:call. */
export const BROWSER_EXTENSION_RESULT_EVENT = "browser:result";

/** A socket that hasn't refreshed its presence for this long is gone. */
const PRESENCE_STALE_MS = 60_000;
/** Presence is refreshed this often while the socket is open. */
export const PRESENCE_REFRESH_MS = 20_000;
const PRESENCE_KEY_TTL_SECONDS = 120;
const presenceKey = (userId: string) => `browser-ext:sockets:${userId}`;

interface PresenceEntry {
  installationId: string;
  connectedAt: number;
  seenAt: number;
}

/**
 * Flow in Chrome: the user's own Chrome, reached through the companion
 * extension's socket. Tracks which extension sockets are online per user (in
 * Redis, so any instance can tell) and delivers browser tool calls to the
 * newest one. Results come back over the socket into ClientToolBridge.
 */
@Injectable()
export class BrowserExtensionService {
  private readonly logger = new Logger(BrowserExtensionService.name);
  private server: Namespace | null = null;

  constructor(private readonly redis: RedisService) {}

  /** The socket namespace, set once the WebSocket gateway is up. */
  attach(server: Namespace): void {
    this.server = server;
  }

  async markOnline(
    userId: string,
    socketId: string,
    installationId: string,
    connectedAt: number,
  ): Promise<void> {
    if (!this.redis.isAvailable()) return;
    const entry: PresenceEntry = {
      installationId,
      connectedAt,
      seenAt: Date.now(),
    };
    await this.redis.hset(presenceKey(userId), socketId, JSON.stringify(entry));
    await this.redis.expire(presenceKey(userId), PRESENCE_KEY_TTL_SECONDS);
  }

  async markOffline(userId: string, socketId: string): Promise<void> {
    if (!this.redis.isAvailable()) return;
    await this.redis.hdel(presenceKey(userId), socketId);
  }

  /** The socket to send this user's browser calls to: the newest live one. */
  async pickSocket(userId: string): Promise<string | null> {
    if (!this.redis.isAvailable()) return null;
    const entries = await this.redis.hgetall(presenceKey(userId));
    const now = Date.now();
    let best: { socketId: string; connectedAt: number } | null = null;
    for (const [socketId, raw] of Object.entries(entries ?? {})) {
      const entry = parseEntry(raw);
      if (!entry || now - entry.seenAt > PRESENCE_STALE_MS) continue;
      if (!best || entry.connectedAt > best.connectedAt) {
        best = { socketId, connectedAt: entry.connectedAt };
      }
    }
    return best?.socketId ?? null;
  }

  async isOnline(userId: string): Promise<boolean> {
    return (await this.pickSocket(userId)) !== null;
  }

  /**
   * An emit for ClientToolBridge.call that sends the call to the extension.
   * Picks the socket once per call; if none is online, the call times out
   * and the model gets a TIMEOUT it can explain.
   */
  emitter(userId: string): (event: ClientToolCallStreamEvent) => void {
    return (event) => {
      void this.pickSocket(userId)
        .then((socketId) => {
          if (!socketId || !this.server) {
            this.logger.warn(
              `[FlowInChrome] No extension online for a browser call`,
            );
            return;
          }
          this.server
            .to(socketId)
            .emit(BROWSER_EXTENSION_CALL_EVENT, event.clientToolCall);
        })
        .catch((error: unknown) => {
          this.logger.warn(
            `[FlowInChrome] Could not deliver a browser call: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    };
  }
}

function parseEntry(raw: string): PresenceEntry | null {
  try {
    const value = JSON.parse(raw) as Partial<PresenceEntry>;
    if (
      typeof value.installationId !== "string" ||
      typeof value.connectedAt !== "number" ||
      typeof value.seenAt !== "number"
    ) {
      return null;
    }
    return value as PresenceEntry;
  } catch {
    return null;
  }
}
