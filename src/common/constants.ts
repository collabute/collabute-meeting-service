import { loadEnv } from '../config/env';
loadEnv();

export const DEFAULT_CHAT_MODEL = process.env.AI_DEFAULT_CHAT_MODEL ?? 'openai/gpt-5.4-mini';
export const FAST_CLASSIFY_MODEL = process.env.AI_FAST_CLASSIFY_MODEL ?? 'openai/gpt-5.4-mini';
export const DEFAULT_EMBEDDING_MODEL = process.env.AI_EMBEDDING_MODEL ?? 'text-embedding-3-large';
export const EMBEDDING_DIMENSIONS = 1536;
export const BLOCKER_ESCALATION_DRAFT_MODEL =
  process.env.AI_BLOCKER_ESCALATION_MODEL ?? 'anthropic/claude-haiku-4.5';
