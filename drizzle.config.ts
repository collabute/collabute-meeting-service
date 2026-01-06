import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

/**
 * NOTE: This service does NOT run migrations.
 * Schema migrations are managed by collabute-gateway.
 * This config is only for introspection/studio purposes.
 */
export default defineConfig({
  out: './drizzle/migrations',
  schema: './src/database/schema/index.ts',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
