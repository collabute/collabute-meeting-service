import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const DEFAULT_NODE_ENV = 'development';

function resolveEnvPath(envFile: string): string {
  return path.isAbsolute(envFile)
    ? envFile
    : path.resolve(process.cwd(), envFile);
}

function loadIfExists(envFile: string): boolean {
  const fullPath = resolveEnvPath(envFile);
  if (!fs.existsSync(fullPath)) return false;
  dotenv.config({ path: fullPath });
  return true;
}

export function loadEnv(): void {
  const explicit = process.env.ENV_FILE;
  if (explicit && loadIfExists(explicit)) return;

  const nodeEnv = process.env.NODE_ENV || DEFAULT_NODE_ENV;
  const candidates = [
    `.env.${nodeEnv}.local`,
    `.env.${nodeEnv}`,
    '.env.local',
    '.env',
  ];

  for (const candidate of candidates) {
    if (loadIfExists(candidate)) return;
  }
}
