import { loadEnv } from '../config/env';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from './schema';
loadEnv();

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL environment variable is required');
}

const max = Number(process.env.DB_POOL_MAX ?? 10);
const idleTimeoutMillis = Number(process.env.DB_POOL_IDLE_TIMEOUT_MS ?? 30000);
const connectionTimeoutMillis = Number(process.env.DB_POOL_CONNECTION_TIMEOUT_MS ?? 10000);

export const pool = new Pool({
  connectionString,
  max: Number.isFinite(max) && max > 0 ? max : 10,
  idleTimeoutMillis:
    Number.isFinite(idleTimeoutMillis) && idleTimeoutMillis > 0 ? idleTimeoutMillis : 30000,
  connectionTimeoutMillis:
    Number.isFinite(connectionTimeoutMillis) && connectionTimeoutMillis > 0
      ? connectionTimeoutMillis
      : 10000,
});

export const db = drizzle(pool, { schema });

export type Database = typeof db;
