import { Injectable, Logger } from '@nestjs/common';

/**
 * Minimal client for the boat REST API (https://docs.boat.dev/api/v1): the
 * dozen calls the cloud browser needs. Plain fetch, no SDK, so nothing pulls
 * an ESM-only package into the service.
 */
export interface BoatSandbox {
  id: string;
  name?: string | null;
  state: string;
  createdAt?: string;
  url?: string | null;
}

export interface BoatNamedSnapshot {
  name: string;
  status: 'saving' | 'ready' | 'failed';
  error?: string;
  sourceSandboxId?: string;
  createdAt?: string;
}

export interface BoatCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  success?: boolean;
}

/** States in which a sandbox is up and takes commands. */
const READY_STATES = new Set(['ready', 'idle', 'running']);
const STOPPED_STATES = new Set(['stopped', 'archived']);
const FAILED_STATES = new Set(['error', 'failed', 'deleted']);

export class BoatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

@Injectable()
export class BoatClient {
  private readonly logger = new Logger(BoatClient.name);
  private readonly baseUrl = (process.env.BOAT_API_URL ?? 'https://boat.dev/api/v1').replace(
    /\/$/,
    '',
  );

  isAvailable(): boolean {
    return Boolean(process.env.BOAT_API_KEY);
  }

  async create(input: {
    name: string;
    from?: string;
    ttlSeconds: number;
    type?: 'small' | 'default';
    idempotencyKey?: string;
    /** False for throwaway machines: no background captures, nothing to save. */
    snapshots?: boolean;
  }): Promise<BoatSandbox> {
    const body = await this.request<{ sandbox?: BoatSandbox } & BoatSandbox>('POST', '/sandboxes', {
      body: {
        name: input.name,
        ttlSeconds: input.ttlSeconds,
        type: input.type ?? 'default',
        // Never put our account's secrets into a user's machine.
        noEnv: true,
        // The user's browsing is theirs: boat keeps no command output or
        // process lists for these machines.
        monitoring: false,
        ...(input.snapshots === false ? { snapshots: false } : {}),
        ...(input.from ? { from: input.from } : {}),
      },
      headers: input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : undefined,
    });
    return body.sandbox ?? body;
  }

  async get(sandboxId: string): Promise<BoatSandbox> {
    const body = await this.request<{ sandbox?: BoatSandbox } & BoatSandbox>(
      'GET',
      `/sandboxes/${encodeURIComponent(sandboxId)}`,
    );
    return body.sandbox ?? body;
  }

  async list(): Promise<BoatSandbox[]> {
    const body = await this.request<{ sandboxes?: BoatSandbox[] }>('GET', '/sandboxes?limit=200');
    return body.sandboxes ?? [];
  }

  async waitUntil(
    sandboxId: string,
    want: 'ready' | 'stopped',
    timeoutMs = 120_000,
  ): Promise<BoatSandbox> {
    const target = want === 'ready' ? READY_STATES : STOPPED_STATES;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const sandbox = await this.get(sandboxId);
      if (target.has(sandbox.state)) return sandbox;
      if (FAILED_STATES.has(sandbox.state)) {
        throw new BoatError(`Sandbox ${sandboxId} is ${sandbox.state}`, 409, sandbox.state);
      }
      if (Date.now() > deadline) {
        throw new BoatError(`Sandbox ${sandboxId} not ${want} in time (${sandbox.state})`, 504);
      }
      await sleep(want === 'ready' ? 1_000 : 2_000);
    }
  }

  async command(
    sandboxId: string,
    command: string,
    timeoutSeconds = 30,
  ): Promise<BoatCommandResult> {
    const body = await this.request<BoatCommandResult & { data?: BoatCommandResult }>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands`,
      { body: { command, timeoutSeconds } },
      (timeoutSeconds + 30) * 1000,
    );
    return body.data ?? body;
  }

  /** Writes a file without the content ever appearing in command history. */
  async writeFile(sandboxId: string, path: string, content: string): Promise<void> {
    await this.request('PUT', `/sandboxes/${encodeURIComponent(sandboxId)}/files`, {
      body: { path, content },
    });
  }

  /** A token-gated HTTPS URL for a port (`…?_token=…`). */
  async hostPort(sandboxId: string, port: number): Promise<string> {
    const body = await this.request<{ url?: string; host?: { url?: string } }>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/host`,
      { body: { port } },
    );
    const url = body.url ?? body.host?.url;
    if (!url) throw new BoatError('boat returned no URL for the port', 502);
    return url;
  }

  /** The desktop stream URL (works about 10 minutes; ask again for a fresh one). */
  async desktopUrl(sandboxId: string, timeoutMs = 30_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const body = await this.request<{
        desktopUrl?: string | null;
        url?: string;
        provisioning?: boolean;
      }>('POST', `/sandboxes/${encodeURIComponent(sandboxId)}/desktop`, { body: {} });
      const url = body.desktopUrl ?? body.url;
      if (url) return url;
      if (!body.provisioning || Date.now() > deadline) {
        throw new BoatError('boat returned no desktop URL', 502);
      }
      await sleep(1_500);
    }
  }

  async stop(sandboxId: string): Promise<void> {
    await this.request('POST', `/sandboxes/${encodeURIComponent(sandboxId)}/stop`, { body: {} });
  }

  async delete(sandboxId: string): Promise<void> {
    await this.request('DELETE', `/sandboxes/${encodeURIComponent(sandboxId)}`, {
      headers: { 'X-Ascii-Confirm-Delete': sandboxId },
    }).catch((error: unknown) => {
      if (error instanceof BoatError && error.status === 404) return;
      throw error;
    });
  }

  async saveNamedSnapshot(sandboxId: string, name: string): Promise<void> {
    await this.request('POST', '/named-snapshots', { body: { sandboxId, name } });
  }

  async getNamedSnapshot(name: string): Promise<BoatNamedSnapshot | null> {
    try {
      const body = await this.request<
        { snapshot?: BoatNamedSnapshot } & Partial<BoatNamedSnapshot>
      >('GET', `/named-snapshots/${encodeURIComponent(name)}`);
      return body.snapshot ?? (body.status ? (body as BoatNamedSnapshot) : null);
    } catch (error) {
      if (error instanceof BoatError && error.status === 404) return null;
      throw error;
    }
  }

  /** A save answers at once; the snapshot is usable once it's `ready`. */
  async waitForSnapshot(name: string, timeoutMs = 10 * 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snapshot = await this.getNamedSnapshot(name);
      if (snapshot?.status === 'ready') return;
      if (snapshot?.status === 'failed') {
        throw new BoatError(`Snapshot ${name} failed: ${snapshot.error ?? 'unknown'}`, 502);
      }
      if (Date.now() > deadline) throw new BoatError(`Snapshot ${name} not ready in time`, 504);
      await sleep(3_000);
    }
  }

  async deleteNamedSnapshot(name: string): Promise<void> {
    await this.request('DELETE', `/named-snapshots/${encodeURIComponent(name)}`).catch(
      (error: unknown) => {
        if (error instanceof BoatError && error.status === 404) return;
        throw error;
      },
    );
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
    timeoutMs = 60_000,
  ): Promise<T> {
    const key = process.env.BOAT_API_KEY;
    if (!key) throw new BoatError('Cloud browser is not configured', 503, 'not_configured');
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!response.ok) {
      const code = typeof json.code === 'string' ? json.code : undefined;
      const message =
        (typeof json.message === 'string' && json.message) ||
        (typeof json.error === 'string' && json.error) ||
        `boat ${method} ${path.split('?')[0]} failed`;
      this.logger.warn(`boat ${method} ${path.split('?')[0]} → ${response.status} ${code ?? ''}`);
      throw new BoatError(message, response.status, code);
    }
    return json as T;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
