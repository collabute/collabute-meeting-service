import { loadEnv } from '../config/env';
loadEnv();

const DEFAULT_MODEL = process.env.DEFAULT_MODEL ?? 'openai/gpt-5.4-mini';

export const DEFAULT_CHAT_MODEL = DEFAULT_MODEL;
export const FAST_CLASSIFY_MODEL = DEFAULT_MODEL;
export const BLOCKER_ESCALATION_DRAFT_MODEL = DEFAULT_MODEL;
export const DEFAULT_EMBEDDING_MODEL = process.env.AI_EMBEDDING_MODEL ?? 'text-embedding-3-large';
export const EMBEDDING_DIMENSIONS = 1536;
