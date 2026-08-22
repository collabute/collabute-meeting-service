jest.mock('@ai-sdk/gateway', () => ({
  createGateway: jest.fn(() => ({
    languageModel: jest.fn((modelId: string) => ({ modelId, provider: 'gateway' })),
    embeddingModel: jest.fn((modelId: string) => ({ modelId, provider: 'gateway' })),
    imageModel: jest.fn((modelId: string) => ({ modelId, provider: 'gateway' })),
  })),
}));
