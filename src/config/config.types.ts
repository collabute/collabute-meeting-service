import { loadEnv } from './env';
import { z } from 'zod';
import {
  parseXaiOrganizationLanguages,
  XAI_TRANSCRIPTION_LANGUAGES,
} from './xai-transcription.config';
import {
  DEFAULT_INNGEST_SERVE_PATH,
  isSafeInngestServePath,
} from '../inngest/inngest-config';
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

export const EnvSchema = z
  .object({
    // Server
    PORT: z.coerce.number().default(3001),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

    // Database (shared with other services)
    DATABASE_URL: urlString,

    // Redis (for live session state)
    REDIS_URL: z.string().optional(),

    // OpenAI (used elsewhere in the service)
    OPENAI_API_KEY: z.string().startsWith('sk-').optional(),

    // Fireworks (for speech input transcription)
    FIREWORKS_API_KEY: z.string().min(1).optional(),

    // Deepgram (legacy real-time transcription provider)
    DEEPGRAM_API_KEY: z.string().optional(),

    // xAI (Speech-to-Text; optional real-time transcription provider)
    XAI_API_KEY: z.string().optional(),

    // Soniox (organization-targeted real-time transcription provider)
    SONIOX_API_KEY: z.string().min(1).optional(),
    SONIOX_STT_MODEL: z.string().min(1).default('stt-rt-v5'),
    SONIOX_STT_WEBSOCKET_URL: z
      .url({ protocol: /^wss$/ })
      .default('wss://stt-rt.soniox.com/transcribe-websocket')
      .transform((url) => url.toString()),
    SONIOX_TRANSCRIPTION_FEATURE_FLAG_SLUG: z.string().min(1).optional(),

    // Live-transcription provider selector: 'deepgram' (default) or 'xai'
    TRANSCRIPTION_PROVIDER: z.enum(['xai', 'deepgram']).default('deepgram'),

    // WorkOS organization-targeted live-transcription rollout.
    WORKOS_API_KEY: z.string().optional(),
    WORKOS_ORGANIZATION_ID_ALIASES_JSON: z
      .string()
      .default('{}')
      .superRefine((value, ctx) => {
        try {
          const parsed: unknown = JSON.parse(value);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('must be a JSON object');
          }
          for (const [source, target] of Object.entries(parsed)) {
            if (!source.trim() || typeof target !== 'string' || !target.trim()) {
              throw new Error('keys and values must be non-empty organization IDs');
            }
          }
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              error instanceof Error
                ? `Invalid WorkOS organization alias map: ${error.message}`
                : 'Invalid WorkOS organization alias map',
          });
        }
      }),
    XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: z.string().min(1).optional(),
    WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(30_000)
      .default(5000),

    // xAI's streaming `language` parameter enables language-specific text
    // formatting. Per-organization values override the optional default.
    XAI_TRANSCRIPTION_DEFAULT_LANGUAGE: z.enum(XAI_TRANSCRIPTION_LANGUAGES).optional(),
    XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES: z
      .string()
      .default('{}')
      .superRefine((value, ctx) => {
        try {
          parseXaiOrganizationLanguages(value);
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: error instanceof Error ? error.message : 'Invalid organization language map',
          });
        }
      }),

    // OpenRouter (all text-generation and embedding access)
    OPENROUTER_API_KEY: z.string().min(1).optional(),
    POSTHOG_PROJECT_API_KEY: z.string().optional(),
    POSTHOG_HOST: optionalUrlString,

    // Inngest
    INNGEST_EVENT_KEY: z.string().optional(),
    INNGEST_SIGNING_KEY: z.string().optional(),
    INNGEST_BASE_URL: optionalUrlString,
    INNGEST_DEV: z.enum(['0', '1']).default('0'),
    INNGEST_SERVE_ORIGIN: optionalUrlString,
    INNGEST_SERVE_HOST: optionalUrlString,
    INNGEST_SERVE_PATH: z
      .string()
      .transform((path) => path.trim())
      .refine(isSafeInngestServePath, 'Must be a safe absolute path')
      .default(DEFAULT_INNGEST_SERVE_PATH),
    INNGEST_CHECKPOINTING_ENABLED: z.enum(['true', 'false']).default('false'),
    INNGEST_STREAMING_ENABLED: z.enum(['true', 'false']).default('false'),
    /** Chat model reasoning depth; lower streams faster. Unset keeps `high`. */
    CHAT_REASONING_EFFORT: z.enum(['low', 'medium', 'high']).optional(),
    MEETING_PROCESSING_OUTBOX_MODE: z.enum(['direct', 'dual', 'outbox']).optional(),
    MEETING_PROCESSING_DISPATCH_MODE: z.enum(['direct', 'dual', 'outbox']).optional(),

    // S3 Storage (for audio chunks)
    S3_ENDPOINT: optionalUrlString,
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    S3_REGION: z.string().default('auto'),
    /**
     * Keep a temporary copy of meeting-room mic audio so speakers can be
     * separated again from the whole recording when the meeting ends. Stored in
     * the files bucket (S3_ARTIFACTS_*) under room-audio/, deleted once the
     * transcript is saved. Needs that bucket and Deepgram.
     */
    ROOM_AUDIO_RELABEL_ENABLED: z.enum(['true', 'false']).default('false'),
    // Chat artifacts (files the agent creates). Each S3_ARTIFACTS_* falls back
    // to the matching S3_* value, so artifacts can use a different store than
    // audio (e.g. the gateway's documents bucket).
    S3_ARTIFACTS_BUCKET: z.string().optional(),
    S3_ARTIFACTS_ENDPOINT: optionalUrlString,
    S3_ARTIFACTS_ACCESS_KEY: z.string().optional(),
    S3_ARTIFACTS_SECRET_KEY: z.string().optional(),
    S3_ARTIFACTS_REGION: z.string().optional(),
    // 'virtual-host' for stores that reject path-style URLs.
    S3_ARTIFACTS_URL_STYLE: z.enum(['path', 'virtual-host']).optional(),
    // Gotenberg HTML → PDF. Unset: PDFs keep only their HTML and the desktop prints them.
    GOTENBERG_URL: optionalUrlString,
    // Model that writes HTML/PDF/Word artifacts (OpenRouter id).
    ARTIFACT_MODEL: z.string().optional(),
    // Vercel AI Gateway, for image artifacts.
    AI_GATEWAY_API_KEY: z.string().optional(),

    // Service URLs (for cross-service communication)
    // Only prepareImplementTask still uses this (task lookup/creation for the
    // implementation strip). Remove once implement works without a task.
    TASK_SERVICE_URL: optionalUrlString,
    // iMessage and Slack sends (CommunicationServiceClient). Unset: they are off.
    COMMUNICATION_SERVICE_URL: optionalUrlString,
    API_GATEWAY_URL: optionalUrlString,
    CALENDAR_WEBHOOK_BASE_URL: optionalUrlString,
    VERCEL_REST_BASE_URL: optionalUrlString,
    VERCEL_MCP_BASE_URL: optionalUrlString,
    VERCEL_BILLING_CHAT_ENABLED: z.string().optional(),

    // Internal service authentication
    INTERNAL_SERVICE_KEY: z.string().min(32).optional(),

    // Web lookups for the chat agents. Context.dev (search, page reading,
    // people lookups) wins when set; Tavily is the search/page fallback. With
    // neither, the web tools are disabled.
    CONTEXT_DEV_API_KEY: z.string().optional(),
    TAVILY_API_KEY: z.string().optional(),

    // App URLs
    APP_URL: z
      .url()
      .default('http://localhost:3001')
      .transform((url) => url.toString()),
    FRONTEND_URL: z
      .url()
      .default('http://localhost:3000')
      .transform((url) => url.toString()),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.INTERNAL_SERVICE_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['INTERNAL_SERVICE_KEY'],
        message: 'INTERNAL_SERVICE_KEY is required in production',
      });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

export function validateEnv(): Env {
  const result = EnvSchema.safeParse(process.env);

  if (!result.success) {
    console.error('Environment validation warnings:');
    for (const issue of result.error.issues) {
      console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Invalid environment variables');
    }
    console.warn('Continuing with partial configuration...');
    return process.env as unknown as Env;
  }

  return result.data;
}
