import type { ConfigService } from '@nestjs/config';
import { WebSearchClient } from './web-search.client';

function createConfigService(apiKey?: string): ConfigService {
  return {
    get: jest.fn((key: string) => (key === 'TAVILY_API_KEY' ? apiKey : undefined)),
  } as unknown as ConfigService;
}

describe('WebSearchClient', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('removes browsing tools when Tavily is not configured', () => {
    const client = new WebSearchClient(createConfigService());

    expect(client.buildWebSearchTools()).toEqual({});
  });

  it('registers both browsing tools when Tavily is configured', () => {
    const client = new WebSearchClient(createConfigService('tavily-test-key'));

    expect(Object.keys(client.buildWebSearchTools())).toEqual(['webSearch', 'fetchWebPage']);
  });

  it('executes web searches through Tavily with bounded result settings', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      Response.json({
        answer: 'Node.js 24 is the current release line.',
        results: [{ title: 'Node.js releases', url: 'https://nodejs.org/en/about/previous-releases' }],
      }),
    ) as jest.MockedFunction<typeof fetch>;
    global.fetch = fetchMock;
    const client = new WebSearchClient(createConfigService('tavily-test-key'));
    const tools = client.buildWebSearchTools();

    const result = await tools.webSearch.execute({
      query: 'latest stable Node.js release',
      maxResults: 3,
      topic: 'general',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.tavily.com/search');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tavily-test-key');
    expect(JSON.parse(String(init.body))).toMatchObject({
      query: 'latest stable Node.js release',
      max_results: 3,
      topic: 'general',
      search_depth: 'basic',
    });
    expect(result).toMatchObject({
      type: 'web_search_results',
      query: 'latest stable Node.js release',
    });
  });
});
