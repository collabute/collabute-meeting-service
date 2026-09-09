export const DEFAULT_INNGEST_SERVE_PATH = '/api/inngest';

export type InngestServePathEnv = {
  INNGEST_SERVE_PATH?: string;
};

export function isSafeInngestServePath(path: string): boolean {
  return /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path);
}

export function inngestServePathFromEnv(
  env: InngestServePathEnv = process.env,
): string {
  const path = env.INNGEST_SERVE_PATH?.trim() ?? DEFAULT_INNGEST_SERVE_PATH;
  if (!isSafeInngestServePath(path)) {
    throw new Error('INNGEST_SERVE_PATH must be a safe absolute path');
  }
  return path;
}
