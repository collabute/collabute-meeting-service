import { hostname } from 'node:os';

export function processInstanceId(env: NodeJS.ProcessEnv = process.env): string {
  const replica = env.RAILWAY_REPLICA_ID?.trim() || hostname();
  return `${replica}-${process.pid}`;
}
