import 'dotenv/config';
import { z } from 'zod';

export const EnvSchema = z.object({
  // Server
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),

  // Database (shared with other services)
  DATABASE_URL: z.string().url(),

  // Redis (for live session state)
  REDIS_URL: z.string().optional(),

  // OpenAI (for Whisper transcription)
  OPENAI_API_KEY: z.string().startsWith('sk-'),

  // Deepgram (for real-time transcription)
  DEEPGRAM_API_KEY: z.string().optional(),

  // Vercel AI Gateway
  VERCEL_AI_GATEWAY_KEY: z.string().optional(),

  // OpenRouter API (for Q&A)
  OPENROUTER_API_KEY: z.string().optional(),

  // Inngest
  INNGEST_EVENT_KEY: z.string().optional(),
  INNGEST_SIGNING_KEY: z.string().optional(),

  // S3 Storage (for audio chunks)
  S3_ENDPOINT: z.string().url().optional().or(z.literal('')),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_REGION: z.string().default('auto'),

  // Service URLs (for cross-service communication)
  TASK_SERVICE_URL: z.string().url().optional(),
  COMMUNICATION_SERVICE_URL: z.string().url().optional(),
  API_GATEWAY_URL: z.string().url().optional(),

  // Internal service authentication
  INTERNAL_SERVICE_KEY: z.string().min(32).optional(),

  // App URLs
  APP_URL: z.string().url().default('http://localhost:3001'),
  FRONTEND_URL: z.string().url().default('http://localhost:3000'),
});

export type Env = z.infer<typeof EnvSchema>;

export function validateEnv(): Env {
  const result = EnvSchema.safeParse(process.env);

  if (!result.success) {
    console.error('Environment validation warnings:');
    for (const issue of result.error.issues) {
      console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    }
    console.warn('Continuing with partial configuration...');
    return process.env as unknown as Env;
  }

  return result.data;
}
