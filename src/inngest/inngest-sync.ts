import {
  inngestServePathFromEnv,
  type InngestServePathEnv,
} from './inngest-config';

export interface InngestSyncEnv extends InngestServePathEnv {
  INNGEST_SIGNING_KEY?: string;
  INNGEST_SERVE_ORIGIN?: string;
  /** @deprecated Temporary v3 compatibility fallback. */
  INNGEST_SERVE_HOST?: string;
}

export interface InngestSyncLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface SyncInngestAppInput {
  port: number | string;
  env: InngestSyncEnv;
  logger: InngestSyncLogger;
  fetchImpl?: typeof fetch;
  attempts?: number;
  retryDelayMs?: number;
}

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 5_000;

/**
 * Register this deployment's functions with the Inngest server on boot.
 *
 * The self-hosted Inngest server also polls each app's serve endpoint (every
 * 60s), so this only closes the gap right after a deploy: new triggers (e.g.
 * `schedule.trigger`) are registered immediately and removed crons stop
 * firing into a 500. A PUT against our own serve endpoint runs the SDK's
 * out-of-band sync; `INNGEST_SERVE_ORIGIN`/`INNGEST_SERVE_PATH` make the SDK
 * advertise the internal service URL instead of the loopback one used here.
 */
export async function syncInngestApp(input: SyncInngestAppInput): Promise<boolean> {
  const { env, logger } = input;
  const servePath = inngestServePathFromEnv(env);
  const serveOrigin = env.INNGEST_SERVE_ORIGIN?.trim() || env.INNGEST_SERVE_HOST?.trim();
  if (!env.INNGEST_SIGNING_KEY || !serveOrigin) {
    logger.info('Skipping Inngest app sync: INNGEST_SIGNING_KEY or INNGEST_SERVE_ORIGIN not set');
    return false;
  }
  if (!env.INNGEST_SERVE_ORIGIN && env.INNGEST_SERVE_HOST) {
    logger.warn('INNGEST_SERVE_HOST is deprecated; use INNGEST_SERVE_ORIGIN');
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const attempts = input.attempts ?? DEFAULT_ATTEMPTS;
  const retryDelayMs = input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const url = `http://127.0.0.1:${input.port}${servePath}`;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, { method: 'PUT' });
      const body = await response.text();
      if (response.ok) {
        logger.info(`Inngest app synced to ${serveOrigin}: ${body}`);
        return true;
      }
      logger.warn(
        `Inngest app sync attempt ${attempt}/${attempts} failed (${response.status}): ${body}`,
      );
    } catch (error) {
      logger.warn(
        `Inngest app sync attempt ${attempt}/${attempts} errored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  logger.warn('Inngest app sync failed; functions may be stale until the next successful sync');
  return false;
}
