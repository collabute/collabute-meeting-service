import { loadEnv } from './env';
import { z } from 'zod';
loadEnv();

// Zod v4: Use z.url() for URL validation (returns ZodURL, coerce to string)
const urlString = z
  .url()
  .transform((url) => url.toString())
  .pipe(z.string());

const optionalUrlString = z
  .union([z.url(), z.literal('')])
  .optional()
  .transform((url) => url?.toString());

export const EnvSchema = z.object({
  // Server
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),

  // Database (shared with other services)
  DATABASE_URL: urlString,

  // Redis (for live session state)
  REDIS_URL: z.string().optional(),

  // OpenAI (for Whisper transcription)
  OPENAI_API_KEY: z.string().startsWith('sk-'),

  // Deepgram (for real-time transcription)
  DEEPGRAM_API_KEY: z.string().optional(),
  RT_TRANSCRIPT_MERGE_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  RT_LOOPBACK_GATING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  RT_LOOPBACK_CORR_THRESHOLD: z.coerce.number().default(0.6),
  RT_LOOPBACK_HIGH_RISK_HOLD_MS: z.coerce.number().default(800),
  RT_MERGE_REORDER_WINDOW_MS: z.coerce.number().default(1200),
  RT_TRANSCRIPT_DEDUPE_WINDOW_SEC: z.coerce.number().default(1.5),
  RT_TRANSCRIPT_DEDUPE_SIM_THRESHOLD: z.coerce.number().default(0.85),
  RT_TRANSCRIPT_REPEAT_WINDOW_SEC: z.coerce.number().default(4),
  RT_TRANSCRIPT_REPEAT_SIM_THRESHOLD: z.coerce.number().default(0.82),
  RT_TRANSCRIPT_DEBUG_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),

  // AI Gateway (for Q&A streaming) - auto-detected by AI SDK
  AI_GATEWAY_API_KEY: z.string().optional(),
  POSTHOG_PROJECT_API_KEY: z.string().optional(),
  POSTHOG_HOST: optionalUrlString,

  // Inngest
  INNGEST_EVENT_KEY: z.string().optional(),
  INNGEST_SIGNING_KEY: z.string().optional(),

  // S3 Storage (for audio chunks)
  S3_ENDPOINT: optionalUrlString,
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_REGION: z.string().default('auto'),

  // Service URLs (for cross-service communication)
  TASK_SERVICE_URL: optionalUrlString,
  COMMUNICATION_SERVICE_URL: optionalUrlString,
  API_GATEWAY_URL: optionalUrlString,
  VERCEL_REST_BASE_URL: optionalUrlString,
  VERCEL_MCP_BASE_URL: optionalUrlString,
  VERCEL_BILLING_CHAT_ENABLED: z.string().optional(),

  // Internal service authentication
  INTERNAL_SERVICE_KEY: z.string().min(32).optional(),

  // App URLs
  APP_URL: z
    .url()
    .default('http://localhost:3001')
    .transform((url) => url.toString()),
  FRONTEND_URL: z
    .url()
    .default('http://localhost:3000')
    .transform((url) => url.toString()),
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
