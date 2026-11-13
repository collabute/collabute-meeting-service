import type { ConfigService } from '@nestjs/config';
import { WebSearchClient } from './web-search.client';

function createConfigService(apiKey?: string, contextDevKey?: string): ConfigService {
  const values: Record<string, string | undefined> = {
    TAVILY_API_KEY: apiKey,
    CONTEXT_DEV_API_KEY: contextDevKey,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

function requestOf(fetchMock: jest.MockedFunction<typeof fetch>, call = 0) {
  const init = fetchMock.mock.calls[call]?.[1] as RequestInit;
  return {
    url: fetchMock.mock.calls[call]?.[0],
    auth: new Headers(init.headers).get('Authorization'),
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  };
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
        results: [
          { title: 'Node.js releases', url: 'https://nodejs.org/en/about/previous-releases' },
        ],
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

describe('WebSearchClient with Context.dev', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function mockFetch(payload: unknown, status = 200) {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(Response.json(payload, { status })) as jest.MockedFunction<typeof fetch>;
    global.fetch = fetchMock;
    return fetchMock;
  }

  function contextDevTools() {
    return new WebSearchClient(
      createConfigService('tavily-test-key', 'ctx-test-key'),
    ).buildWebSearchTools();
  }

  it('adds the people lookups and prefers Context.dev over Tavily', () => {
    expect(Object.keys(contextDevTools())).toEqual([
      'webSearch',
      'fetchWebPage',
      'findPeople',
      'lookupPerson',
    ]);
  });

  it('searches through Context.dev and returns the shared result shape', async () => {
    const fetchMock = mockFetch({
      query: 'DFHQ contact',
      results: [
        {
          url: 'https://dfhq.example/contact',
          title: 'Contact DFHQ',
          description: 'Reach the team',
          relevance: 'high',
        },
      ],
    });

    const result = await contextDevTools().webSearch.execute({
      query: 'DFHQ contact',
      maxResults: 3,
      topic: 'news',
    });

    const request = requestOf(fetchMock);
    expect(request.url).toBe('https://api.context.dev/v1/web/search');
    expect(request.auth).toBe('Bearer ctx-test-key');
    expect(request.body).toMatchObject({
      query: 'DFHQ contact',
      numResults: 3,
      freshness: 'last_week',
    });
    expect(result).toEqual({
      type: 'web_search_results',
      query: 'DFHQ contact',
      results: [
        { title: 'Contact DFHQ', url: 'https://dfhq.example/contact', snippet: 'Reach the team' },
      ],
    });
  });

  it('reads a page as Markdown and reports a failed read as a tool error', async () => {
    const fetchMock = mockFetch({
      url: 'https://dfhq.example/contact',
      markdown: { requested: true, success: true, data: '# Contact\nhello@dfhq.example' },
    });
    const tools = contextDevTools();

    expect(await tools.fetchWebPage.execute({ url: 'https://dfhq.example/contact' })).toEqual({
      type: 'web_page',
      url: 'https://dfhq.example/contact',
      content: '# Contact\nhello@dfhq.example',
    });
    expect(requestOf(fetchMock).body).toEqual({
      url: 'https://dfhq.example/contact',
      formats: { markdown: true },
      sharedParams: { mainContentOnly: true },
    });

    mockFetch({ markdown: { requested: true, success: false, data: null, message: 'Blocked' } });
    expect(await tools.fetchWebPage.execute({ url: 'https://dfhq.example/contact' })).toMatchObject(
      {
        type: 'tool_error',
      },
    );
  });

  it('finds people and keeps only the fields the agent needs', async () => {
    const fetchMock = mockFetch({
      results: [
        {
          name: 'Rana Example',
          description: 'Partnerships at DFHQ',
          profiles: ['https://linkedin.example/in/rana'],
          location: { city: 'Dubai', region: null, country_code: 'AE' },
          role: { title: 'Partnerships Lead', company: { name: 'DFHQ', domain: 'dfhq.example' } },
          skills: ['partnerships'],
        },
      ],
    });

    const result = await contextDevTools().findPeople.execute({
      query: 'Rana partnerships DFHQ Dubai',
    });

    expect(requestOf(fetchMock).url).toBe('https://api.context.dev/v1/people/search');
    expect(requestOf(fetchMock).body).toEqual({
      query: 'Rana partnerships DFHQ Dubai',
      mode: 'fast',
    });
    expect(result).toEqual({
      type: 'people_search_results',
      query: 'Rana partnerships DFHQ Dubai',
      people: [
        {
          name: 'Rana Example',
          description: 'Partnerships at DFHQ',
          title: 'Partnerships Lead',
          company: 'DFHQ',
          companyDomain: 'dfhq.example',
          location: 'Dubai, AE',
          profiles: ['https://linkedin.example/in/rana'],
        },
      ],
    });
  });

  it('looks up a person by name and company and returns their contact details', async () => {
    const fetchMock = mockFetch({
      match: {
        status: 'candidate',
        score: 92,
        person: {
          name: { full: 'Rana Example' },
          email: 'rana@dfhq.example',
          location: { display: 'Dubai, UAE' },
          social_urls: ['https://linkedin.example/in/rana'],
          website_urls: [],
          current_role: {
            title: 'Partnerships Lead',
            organization: { name: 'DFHQ', domain: 'dfhq.example' },
          },
        },
      },
    });

    const result = await contextDevTools().lookupPerson.execute({
      firstName: 'Rana',
      lastName: 'Example',
      company: 'DFHQ',
    });

    expect(requestOf(fetchMock).url).toBe('https://api.context.dev/v1/people/enrich');
    expect(requestOf(fetchMock).body).toEqual({
      name: { first: 'Rana', last: 'Example' },
      company: { name: 'DFHQ' },
    });
    expect(result).toMatchObject({
      type: 'person_profile',
      found: true,
      name: 'Rana Example',
      email: 'rana@dfhq.example',
      company: 'DFHQ',
      profiles: ['https://linkedin.example/in/rana'],
    });
  });

  it('says when nobody matched, and asks for more than a first name', async () => {
    mockFetch({ match: { status: 'not_found', score: null, person: null } });
    const tools = contextDevTools();
    expect(await tools.lookupPerson.execute({ email: 'nobody@example.com' })).toEqual({
      type: 'person_profile',
      found: false,
    });

    const fetchMock = mockFetch({});
    expect(await tools.lookupPerson.execute({ firstName: 'Rana', company: 'DFHQ' })).toMatchObject({
      type: 'tool_error',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
