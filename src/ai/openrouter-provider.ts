import { createOpenAI } from '@ai-sdk/openai';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENROUTER_CHAT_MODEL = 'openai/gpt-5.6-terra';
export const OPENROUTER_EMBEDDING_MODEL = 'openai/text-embedding-3-large';

export function createOpenRouterProvider(apiKey: string): ReturnType<typeof createOpenAI> {
  return createOpenAI({
    apiKey,
    baseURL: OPENROUTER_BASE_URL,
    name: 'openrouter',
    headers: {
      'HTTP-Referer': 'https://collabute.ai',
      'X-Title': 'Collabute',
    },
  });
}
