import { Injectable, Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import { z } from 'zod';
import { RedisService } from '../../redis';

/** Desktop → server: the coding agents and projects on this Mac (on connect and on change). */
export const MAC_AGENTS_PRESENCE_EVENT = 'local-agents:presence';
/** Server → desktop: start a run for this job. */
export const MAC_AGENT_START_EVENT = 'local-agent:start';
/** Server → desktop: pass this to the job's running agent. */
export const MAC_AGENT_STEER_EVENT = 'local-agent:steer';
/** Server → desktop: stop the job's run. */
export const MAC_AGENT_STOP_EVENT = 'local-agent:stop';
/** Server → desktop: the user answered the run's question on another screen. */
export const MAC_AGENT_DECISION_EVENT = 'local-agent:decision';

export const MAC_AGENT_IDS = ['codex', 'claude', 'grok'] as const;
export type MacAgentId = (typeof MAC_AGENT_IDS)[number];

/** How Flow names each agent, out loud and in the notch. */
export const MAC_AGENT_LABELS: Record<MacAgentId, string> = {
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
};

export const MacControlCapabilitySchema = z.object({
  version: z.number().int().min(1).max(1_000),
  accessibility: z.boolean(),
  screenRecording: z.boolean(),
});

export type MacControlCapability = z.infer<typeof MacControlCapabilitySchema>;

/** The desktop socket that takes `mac-control:call`, and what it can do. */
export interface MacControlTarget {
  socketId: string;
  capability: MacControlCapability;
}

/** What came back for an emit that waits for the desktop's acknowledgement. */
export type MacAckOutcome =
  | { kind: 'ack'; response: unknown }
  /** No desktop socket took the event (it disconnected). */
  | { kind: 'offline' }
  | { kind: 'timeout' }
  /** The caller stopped waiting; the desktop may still finish the call. */
  | { kind: 'aborted' };

export const MacAgentsPresenceSchema = z.object({
  agents: z
    .array(
      z.object({
        id: z.enum(MAC_AGENT_IDS),
        version: z.string().max(40).nullable().optional(),
        signedIn: z.boolean(),
      }),
    )
    .max(3),
  /** Folders the user works in. Names and repos only; paths stay on the Mac. */
  projects: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        repo: z.string().trim().max(120).nullable().optional(),
      }),
    )
    .max(50)
    .default([]),
  preferred: z.enum(MAC_AGENT_IDS).nullable().optional(),
  /** Jobs this Mac is running right now; any other active Mac job has lost its run. */
  activeJobs: z.array(z.string().max(64)).max(20).optional(),
  /**
   * Flow can use this Mac itself (mac_* tools over `mac-control:call`). The
   * permissions say what works: Accessibility for reading and acting in apps,
   * Screen Recording for screenshots. A malformed value is dropped rather
   * than failing the whole report, so the coding agents still show.
   */
  macControl: MacControlCapabilitySchema.optional().catch(undefined),
});

export type MacAgentsPresence = z.infer<typeof MacAgentsPresenceSchema>;

/** The agent that ran a Mac job, from its "<Agent> · <title>" title. */
export function macAgentOfJob(job: { title: string }): MacAgentId | null {
  const label = job.title.split(' · ')[0];
  return MAC_AGENT_IDS.find((id) => MAC_AGENT_LABELS[id] === label) ?? null;
}

export interface MacAgentStartPayload {
  jobId: string;
  agent: MacAgentId;
  title: string;
  task: string;
  /** A project name from the presence report; computer-mode runs may have none. */
  project?: string;
  /** "computer": a task in the user's Mac apps and websites, not code. */
  mode?: 'code' | 'computer';
  /** An earlier job this continues: the Mac resumes its agent session and folder. */
  continues?: string;
  /** The earlier job's task and result, for a Mac that doesn't have its session. */
  previous?: { task: string; summary?: string };
}

/** A socket that hasn't refreshed its presence for this long is gone. */
const PRESENCE_STALE_MS = 60_000;
/** Presence is refreshed this often while the socket is open. */
export const MAC_AGENTS_REFRESH_MS = 20_000;
const PRESENCE_KEY_TTL_SECONDS = 120;
const presenceKey = (userId: string) => `mac-agents:sockets:${userId}`;

/** A desktop reported (`report`) or its socket closed (`offline`). */
export type MacAgentsChange = { userId: string; kind: 'report' | 'offline' };

interface PresenceEntry {
  connectedAt: number;
  seenAt: number;
  presence: MacAgentsPresence;
}

/**
 * Codex, Claude and Grok on the user's Mac, run by the desktop app. Keeps
 * what each desktop socket reported (in Redis, so any instance can tell) and
 * sends run commands to the newest one. Progress comes back over HTTP
 * (POST /api/agent-jobs/:id/events).
 */
@Injectable()
export class MacAgentsService {
  private readonly logger = new Logger(MacAgentsService.name);
  private server: Namespace | null = null;
  private readonly listeners = new Set<(change: MacAgentsChange) => void>();

  constructor(private readonly redis: RedisService) {}

  onChange(listener: (change: MacAgentsChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(change: MacAgentsChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (error) {
        this.logger.warn(`Mac agents listener failed: ${String(error)}`);
      }
    }
  }

  /** The socket namespace, set once the WebSocket gateway is up. */
  attach(server: Namespace): void {
    this.server = server;
  }

  async report(
    userId: string,
    socketId: string,
    presence: MacAgentsPresence,
    connectedAt: number,
  ): Promise<void> {
    if (!this.redis.isAvailable()) return;
    const entry: PresenceEntry = { connectedAt, seenAt: Date.now(), presence };
    await this.redis.hset(presenceKey(userId), socketId, JSON.stringify(entry));
    await this.redis.expire(presenceKey(userId), PRESENCE_KEY_TTL_SECONDS);
  }

  /** A fresh report from the desktop (not the periodic refresh). */
  reported(userId: string): void {
    this.changed({ userId, kind: 'report' });
  }

  async markOffline(userId: string, socketId: string): Promise<void> {
    if (!this.redis.isAvailable()) return;
    await this.redis.hdel(presenceKey(userId), socketId);
    this.changed({ userId, kind: 'offline' });
  }

  /** Every live desktop's report, newest first. */
  async live(userId: string): Promise<MacAgentsPresence[]> {
    if (!this.redis.isAvailable()) return [];
    const entries = await this.redis.hgetall(presenceKey(userId));
    const now = Date.now();
    return Object.values(entries ?? {})
      .map(parseEntry)
      .filter((entry): entry is PresenceEntry => !!entry && now - entry.seenAt <= PRESENCE_STALE_MS)
      .sort((a, b) => b.connectedAt - a.connectedAt)
      .map((entry) => entry.presence);
  }

  /** The newest live desktop and what it reported; null when no Mac is online. */
  async current(userId: string): Promise<{ socketId: string; presence: MacAgentsPresence } | null> {
    if (!this.redis.isAvailable()) return null;
    const entries = await this.redis.hgetall(presenceKey(userId));
    const now = Date.now();
    let best: (PresenceEntry & { socketId: string }) | null = null;
    for (const [socketId, raw] of Object.entries(entries ?? {})) {
      const entry = parseEntry(raw);
      if (!entry || now - entry.seenAt > PRESENCE_STALE_MS) continue;
      if (!best || entry.connectedAt > best.connectedAt) best = { ...entry, socketId };
    }
    return best ? { socketId: best.socketId, presence: best.presence } : null;
  }

  /** What Flow can offer: the Mac's presence when it has at least one signed-in agent. */
  async available(userId: string): Promise<MacAgentsPresence | null> {
    const current = await this.current(userId).catch(() => null);
    if (!current?.presence.agents.some((agent) => agent.signedIn)) return null;
    return current.presence;
  }

  /**
   * The newest live desktop that lets Flow use the Mac itself, or null.
   * Independent of the coding agents: a Mac with none signed in can still
   * be read and driven.
   */
  async macControl(userId: string): Promise<MacControlTarget | null> {
    if (!this.redis.isAvailable()) return null;
    const entries = await this.redis.hgetall(presenceKey(userId));
    const now = Date.now();
    let best: (PresenceEntry & { socketId: string }) | null = null;
    for (const [socketId, raw] of Object.entries(entries ?? {})) {
      const entry = parseEntry(raw);
      if (!entry?.presence.macControl || now - entry.seenAt > PRESENCE_STALE_MS) continue;
      if (!best || entry.connectedAt > best.connectedAt) best = { ...entry, socketId };
    }
    const capability = best?.presence.macControl;
    return best && capability ? { socketId: best.socketId, capability } : null;
  }

  /**
   * Whether this user's desktop socket is still live and lets Flow use the
   * Mac. A held call is approved only on the socket that held it.
   */
  async macControlSocketLive(userId: string, socketId: string): Promise<boolean> {
    if (!this.redis.isAvailable() || !socketId) return false;
    const entries = await this.redis.hgetall(presenceKey(userId));
    const raw = entries?.[socketId];
    const entry = raw ? parseEntry(raw) : null;
    return Boolean(entry?.presence.macControl && Date.now() - entry.seenAt <= PRESENCE_STALE_MS);
  }

  /**
   * Sends `event` to one desktop socket and waits up to `timeoutMs` for its
   * acknowledgement. Works across instances: the Redis adapter (8.1+)
   * forwards the event to the instance holding the socket and the ack back.
   * `abortSignal` stops the wait, not the call.
   */
  async emitWithAck(
    socketId: string,
    event: string,
    payload: unknown,
    timeoutMs: number,
    abortSignal?: AbortSignal,
  ): Promise<MacAckOutcome> {
    const server = this.server;
    if (!server) return { kind: 'offline' };
    if (abortSignal?.aborted) return { kind: 'aborted' };
    const sent = (async (): Promise<MacAckOutcome> => {
      try {
        const responses: unknown = await server
          .to(socketId)
          .timeout(timeoutMs)
          .emitWithAck(event, payload);
        const list = Array.isArray(responses) ? responses : [];
        return list.length > 0 ? { kind: 'ack', response: list[0] } : { kind: 'offline' };
      } catch (error) {
        // A late server count can time the broadcast out after the desktop answered.
        const responses = (error as { responses?: unknown } | null)?.responses;
        if (Array.isArray(responses) && responses.length > 0) {
          return { kind: 'ack', response: responses[0] };
        }
        return { kind: 'timeout' };
      }
    })();
    if (!abortSignal) return sent;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<MacAckOutcome>((resolve) => {
      onAbort = () => resolve({ kind: 'aborted' });
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([sent, aborted]);
    } finally {
      if (onAbort) abortSignal.removeEventListener('abort', onAbort);
    }
  }

  /** Sends a run command to the user's Mac. False when no Mac is online. */
  async send(userId: string, event: string, payload: unknown): Promise<boolean> {
    const current = await this.current(userId);
    if (!current || !this.server) return false;
    this.server.to(current.socketId).emit(event, payload);
    this.logger.log(`[MacAgents] ${event} sent to the user's Mac`);
    return true;
  }
}

function parseEntry(raw: string): PresenceEntry | null {
  try {
    const value = JSON.parse(raw) as Partial<PresenceEntry>;
    if (typeof value.connectedAt !== 'number' || typeof value.seenAt !== 'number') return null;
    const presence = MacAgentsPresenceSchema.safeParse(value.presence);
    if (!presence.success) return null;
    return { connectedAt: value.connectedAt, seenAt: value.seenAt, presence: presence.data };
  } catch {
    return null;
  }
}

/** The agent to use: the one asked for if signed in, else the preferred one, else the first. */
export function pickMacAgent(
  presence: MacAgentsPresence,
  requested: MacAgentId | 'auto' | undefined,
): MacAgentId | null {
  const signedIn = presence.agents.filter((agent) => agent.signedIn).map((agent) => agent.id);
  if (requested && requested !== 'auto') return signedIn.includes(requested) ? requested : null;
  if (presence.preferred && signedIn.includes(presence.preferred)) return presence.preferred;
  for (const id of ['claude', 'codex', 'grok'] as const) {
    if (signedIn.includes(id)) return id;
  }
  return null;
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
/** Words people add around a project's name ("the desktop repo"). */
const FILLER_WORDS = new Set(['the', 'my', 'our', 'project', 'repo', 'repository', 'app', 'code']);

/**
 * The project a request means: an exact name or repo match, else a single
 * partial match, else the only project there is. `choices` when it's unclear.
 */
export function pickMacProject(
  presence: MacAgentsPresence,
  requested: string | undefined,
): { project: string } | { choices: string[] } {
  const names = presence.projects.map((project) => project.name);
  if (!requested?.trim()) {
    return names.length === 1 ? { project: names[0] } : { choices: names };
  }
  const want = normalize(requested);
  const words = requested
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word && !FILLER_WORDS.has(word));
  const keys = presence.projects.map((project) => ({
    name: project.name,
    keys: [project.name, project.repo ?? '', project.repo?.split('/').pop() ?? '']
      .map(normalize)
      .filter(Boolean),
  }));
  const exact = keys.filter((entry) => entry.keys.includes(want));
  if (exact.length === 1) return { project: exact[0].name };
  const partial = keys.filter((entry) =>
    entry.keys.some(
      (key) =>
        key.includes(want) ||
        (words.length > 0 && words.every((word) => key.includes(word))) ||
        (key.length >= 4 && want.includes(key)),
    ),
  );
  if (partial.length === 1) return { project: partial[0].name };
  return { choices: (partial.length > 1 ? partial : keys).map((entry) => entry.name) };
}
