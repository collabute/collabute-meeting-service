import type { generateText } from 'ai';

export const AI_GATEWAY_CHAT_MODEL = 'openai/gpt-5.6-luna';
export const AI_GATEWAY_EMBEDDING_MODEL = 'openai/text-embedding-3-large';

type AiProviderOptions = NonNullable<Parameters<typeof generateText>[0]['providerOptions']>;

export function mergeBedrockGatewayProviderOptions(
  providerOptions?: AiProviderOptions | Record<string, Record<string, unknown>>,
): AiProviderOptions {
  return {
    ...(providerOptions ?? {}),
    gateway: {
      ...((providerOptions?.gateway as Record<string, unknown> | undefined) ?? {}),
      order: ['bedrock', 'openai'],
      only: ['bedrock', 'openai'],
    },
  } as AiProviderOptions;
}
