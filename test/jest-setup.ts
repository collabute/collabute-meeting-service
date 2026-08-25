jest.mock('@ai-sdk/openai', () => ({
  createOpenAI: jest.fn(() => ({
    chat: jest.fn((modelId: string) => ({ modelId, provider: 'openrouter.chat' })),
    embeddingModel: jest.fn((modelId: string) => ({
      modelId,
      provider: 'openrouter.embedding',
    })),
  })),
}));
