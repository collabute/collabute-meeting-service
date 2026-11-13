import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { ToolDefinition } from '../../ai';
import { buildToolErrorEnvelope } from './tool-error-envelope';

const CONTEXT_DEV_URL = 'https://api.context.dev/v1';
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';
const REQUEST_TIMEOUT_MS = 15_000;
/** People enrichment looks across several sources and can take longer than a page read. */
const PEOPLE_TIMEOUT_MS = 30_000;
const SNIPPET_MAX_CHARS = 600;
const ANSWER_MAX_CHARS = 1_500;
const PAGE_CONTENT_MAX_CHARS = 8_000;
const PEOPLE_MAX_RESULTS = 5;

interface TavilySearchResult {
  title?: string;
  url?: string;
  content?: string;
  published_date?: string;
}

interface TavilyExtractResult {
  url?: string;
  raw_content?: string;
}

interface TavilyExtractFailure {
  url?: string;
  error?: string;
}

interface ContextDevSearchResult {
  url?: string;
  title?: string;
  description?: string;
}

interface ContextDevOutput {
  success?: boolean | null;
  data?: unknown;
  message?: string;
  error_code?: string;
}

interface ContextDevPerson {
  name?: string | null;
  description?: string | null;
  profiles?: string[];
  location?: { city?: string | null; region?: string | null; country_code?: string | null };
  role?: {
    title?: string | null;
    company?: { name?: string | null; domain?: string | null } | null;
  };
}

interface ContextDevEnrichedPerson {
  name?: { full?: string; first?: string; last?: string };
  email?: string;
  bio?: string;
  location?: { display?: string };
  social_urls?: string[];
  website_urls?: string[];
  current_role?: { title?: string; organization?: { name?: string; domain?: string } };
}

/**
 * Web lookup tools for the chat agents (Home chat and meeting chat).
 *
 * Context.dev backs them when CONTEXT_DEV_API_KEY is set, and adds people
 * lookups. Otherwise web search and page reading fall back to Tavily
 * (TAVILY_API_KEY). With neither key the tools don't exist. None of them needs
 * a per-user connection.
 */
@Injectable()
export class WebSearchClient {
  private readonly logger = new Logger(WebSearchClient.name);
  private readonly contextDevKey: string | undefined;
  private readonly tavilyKey: string | undefined;
  private warnedUnavailable = false;

  constructor(private readonly config: ConfigService) {
    this.contextDevKey = this.config.get<string>('CONTEXT_DEV_API_KEY')?.trim() || undefined;
    this.tavilyKey = this.config.get<string>('TAVILY_API_KEY')?.trim() || undefined;
  }

  buildWebSearchTools(): Record<string, ToolDefinition> {
    if (!this.contextDevKey && !this.tavilyKey) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.logger.warn(
          'Neither CONTEXT_DEV_API_KEY nor TAVILY_API_KEY is configured — web lookup tools are disabled for the chat agent.',
        );
      }
      return {};
    }

    const tools: Record<string, ToolDefinition> = {
      webSearch: {
        description:
          'Search the public web for current, external information — news, documentation, ' +
          'companies, organizations, contact pages, prices, or anything not available in the ' +
          "user's workspace tools. Call this when the answer depends on information outside " +
          "Collabute's connected integrations or likely to have changed recently. Do not use " +
          "it for questions about the user's own meetings, tasks, or messages.",
        inputSchema: z.object({
          query: z.string().min(1).describe('The web search query'),
          maxResults: z
            .number()
            .int()
            .min(1)
            .max(10)
            .default(5)
            .describe('Maximum number of results to return (default 5)'),
          topic: z
            .enum(['general', 'news'])
            .default('general')
            .describe('Use "news" for recent/current-events queries'),
        }),
        execute: async (args: unknown) => this.executeWebSearch(args),
      },
      fetchWebPage: {
        description:
          'Fetch and read the text content of a specific public web page URL (e.g. one ' +
          'returned by webSearch, or a company contact page). Use for reading documentation, ' +
          'articles, or pages the user links. Not for Vercel deployment URLs (use ' +
          'fetchVercelUrl) or workspace content.',
        inputSchema: z.object({
          url: z.string().url().describe('The public web page URL to fetch'),
        }),
        execute: async (args: unknown) => this.executeFetchWebPage(args),
      },
    };
    if (!this.contextDevKey) return tools;

    tools.findPeople = {
      description:
        'Find people on the public web from a description: role, employer, location, ' +
        'background (e.g. "Rana, partnerships at DFHQ in Dubai"). Returns names, current ' +
        'role and employer, location and public profile URLs. Use it to identify someone ' +
        'mentioned in a meeting, then lookupPerson for their contact details.',
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .max(500)
          .describe('Who to find: name if known, role, company, location'),
      }),
      execute: async (args: unknown) => this.executeFindPeople(args),
    };
    tools.lookupPerson = {
      description:
        "Look up one person's public profile and work contact details (email when " +
        'available, current role, profile links). Needs an email, a profile URL, or a ' +
        'first and last name, plus a company when known. Only report contact details ' +
        'this tool or a web page actually returned.',
      inputSchema: z.object({
        firstName: z.string().optional().describe('First name'),
        lastName: z.string().optional().describe('Last name'),
        email: z.string().optional().describe('Email address, if known'),
        profileUrl: z.string().url().optional().describe('A public profile URL, if known'),
        company: z.string().optional().describe('Company name the person works at'),
        companyDomain: z.string().optional().describe('Company website domain, e.g. dfhq.com'),
        location: z.string().optional().describe('City or country'),
      }),
      execute: async (args: unknown) => this.executeLookupPerson(args),
    };
    return tools;
  }

  private async executeWebSearch(args: unknown): Promise<unknown> {
    const {
      query,
      maxResults = 5,
      topic = 'general',
    } = this.normalizeToolArgs(args) as {
      query?: string;
      maxResults?: number;
      topic?: 'general' | 'news';
    };

    if (this.contextDevKey) {
      try {
        const { ok, status, payload } = await this.contextDev('/web/search', {
          query,
          numResults: maxResults,
          descriptionMaxCharacters: SNIPPET_MAX_CHARS,
          ...(topic === 'news' ? { freshness: 'last_week' } : {}),
        });
        if (!ok) {
          this.logger.warn(
            `Context.dev search failed (${status}): ${JSON.stringify(payload).slice(0, 500)}`,
          );
          return this.toolError('webSearch', payload, status);
        }
        const results = Array.isArray(payload.results)
          ? (payload.results as ContextDevSearchResult[])
          : [];
        return {
          type: 'web_search_results',
          query,
          results: results.slice(0, maxResults).map((result) => ({
            title: result.title ?? '',
            url: result.url ?? '',
            snippet: this.truncate(result.description ?? '', SNIPPET_MAX_CHARS).text,
          })),
        };
      } catch (error) {
        this.logger.warn(`Context.dev search request error: ${String(error)}`);
        return this.toolError('webSearch', error);
      }
    }

    try {
      const { ok, status, payload } = await this.post(TAVILY_SEARCH_URL, this.tavilyKey, {
        query,
        max_results: maxResults,
        topic,
        search_depth: 'basic',
        include_answer: true,
      });
      if (!ok) {
        this.logger.warn(
          `Tavily search failed (${status}): ${JSON.stringify(payload).slice(0, 500)}`,
        );
        return this.toolError('webSearch', payload, status);
      }

      const rawResults = Array.isArray(payload.results)
        ? (payload.results as TavilySearchResult[])
        : [];
      return {
        type: 'web_search_results',
        query,
        answer:
          typeof payload.answer === 'string'
            ? this.truncate(payload.answer, ANSWER_MAX_CHARS).text
            : undefined,
        results: rawResults.map((result) => ({
          title: result.title ?? '',
          url: result.url ?? '',
          snippet: this.truncate(result.content ?? '', SNIPPET_MAX_CHARS).text,
          ...(result.published_date ? { publishedDate: result.published_date } : {}),
        })),
      };
    } catch (error) {
      this.logger.warn(`Tavily search request error: ${String(error)}`);
      return this.toolError('webSearch', error);
    }
  }

  private async executeFetchWebPage(args: unknown): Promise<unknown> {
    const { url = '' } = this.normalizeToolArgs(args) as { url?: string };

    if (this.contextDevKey) {
      try {
        const { ok, status, payload } = await this.contextDev('/web/scrape', {
          url,
          formats: { markdown: true },
          sharedParams: { mainContentOnly: true },
        });
        if (!ok) {
          this.logger.warn(
            `Context.dev scrape failed (${status}): ${JSON.stringify(payload).slice(0, 500)}`,
          );
          return this.toolError('fetchWebPage', payload, status);
        }
        const markdown = payload.markdown as ContextDevOutput | undefined;
        if (!markdown?.success || typeof markdown.data !== 'string' || !markdown.data) {
          return this.toolError(
            'fetchWebPage',
            markdown?.message ?? 'The page could not be fetched or contained no readable content.',
            status,
          );
        }
        return this.webPage(typeof payload.url === 'string' ? payload.url : url, markdown.data);
      } catch (error) {
        this.logger.warn(`Context.dev scrape request error: ${String(error)}`);
        return this.toolError('fetchWebPage', error);
      }
    }

    try {
      const { ok, status, payload } = await this.post(TAVILY_EXTRACT_URL, this.tavilyKey, {
        urls: [url],
      });
      if (!ok) {
        this.logger.warn(
          `Tavily extract failed (${status}): ${JSON.stringify(payload).slice(0, 500)}`,
        );
        return this.toolError('fetchWebPage', payload, status);
      }

      const failures = Array.isArray(payload.failed_results)
        ? (payload.failed_results as TavilyExtractFailure[])
        : [];
      const results = Array.isArray(payload.results)
        ? (payload.results as TavilyExtractResult[])
        : [];
      const extracted = results.find(
        (result) => typeof result.raw_content === 'string' && result.raw_content.length > 0,
      );

      if (!extracted) {
        const failure = failures[0];
        return this.toolError(
          'fetchWebPage',
          failure?.error ?? 'The page could not be fetched or contained no readable content.',
          status,
        );
      }

      return this.webPage(extracted.url ?? url, extracted.raw_content ?? '');
    } catch (error) {
      this.logger.warn(`Tavily extract request error: ${String(error)}`);
      return this.toolError('fetchWebPage', error);
    }
  }

  private async executeFindPeople(args: unknown): Promise<unknown> {
    const { query } = this.normalizeToolArgs(args) as { query?: string };
    try {
      const { ok, status, payload } = await this.contextDev(
        '/people/search',
        { query, mode: 'fast' },
        PEOPLE_TIMEOUT_MS,
      );
      if (!ok) {
        this.logger.warn(
          `Context.dev people search failed (${status}): ${JSON.stringify(payload).slice(0, 500)}`,
        );
        return this.toolError('findPeople', payload, status);
      }
      const people = Array.isArray(payload.results) ? (payload.results as ContextDevPerson[]) : [];
      return {
        type: 'people_search_results',
        query,
        people: people.slice(0, PEOPLE_MAX_RESULTS).map((person) => ({
          name: person.name ?? null,
          description: person.description
            ? this.truncate(person.description, SNIPPET_MAX_CHARS).text
            : null,
          title: person.role?.title ?? null,
          company: person.role?.company?.name ?? null,
          companyDomain: person.role?.company?.domain ?? null,
          location:
            [person.location?.city, person.location?.region, person.location?.country_code]
              .filter(Boolean)
              .join(', ') || null,
          profiles: person.profiles ?? [],
        })),
      };
    } catch (error) {
      this.logger.warn(`Context.dev people search request error: ${String(error)}`);
      return this.toolError('findPeople', error);
    }
  }

  private async executeLookupPerson(args: unknown): Promise<unknown> {
    const input = this.normalizeToolArgs(args) as {
      firstName?: string;
      lastName?: string;
      email?: string;
      profileUrl?: string;
      company?: string;
      companyDomain?: string;
      location?: string;
    };
    const hasName = Boolean(input.firstName?.trim() && input.lastName?.trim());
    if (!input.email && !input.profileUrl && !hasName) {
      return this.toolError(
        'lookupPerson',
        'Give an email, a profile URL, or both a first and last name. Use findPeople first when only part of the name is known.',
      );
    }
    try {
      const { ok, status, payload } = await this.contextDev(
        '/people/enrich',
        {
          ...(hasName ? { name: { first: input.firstName, last: input.lastName } } : {}),
          ...(input.email ? { email: input.email } : {}),
          ...(input.profileUrl ? { social_urls: [input.profileUrl] } : {}),
          ...(input.company || input.companyDomain
            ? {
                company: {
                  ...(input.company ? { name: input.company } : {}),
                  ...(input.companyDomain ? { domain: input.companyDomain } : {}),
                },
              }
            : {}),
          ...(input.location ? { location: { city: input.location } } : {}),
        },
        PEOPLE_TIMEOUT_MS,
      );
      if (!ok) {
        this.logger.warn(
          `Context.dev people enrich failed (${status}): ${JSON.stringify(payload).slice(0, 500)}`,
        );
        return this.toolError('lookupPerson', payload, status);
      }
      const match = payload.match as
        | { status?: string; score?: number | null; person?: ContextDevEnrichedPerson | null }
        | undefined;
      const person = match?.person;
      if (match?.status !== 'candidate' || !person) {
        return { type: 'person_profile', found: false };
      }
      return {
        type: 'person_profile',
        found: true,
        matchScore: match.score ?? null,
        name:
          person.name?.full ??
          ([person.name?.first, person.name?.last].filter(Boolean).join(' ') || null),
        email: person.email ?? null,
        title: person.current_role?.title ?? null,
        company: person.current_role?.organization?.name ?? null,
        companyDomain: person.current_role?.organization?.domain ?? null,
        location: person.location?.display ?? null,
        bio: person.bio ? this.truncate(person.bio, SNIPPET_MAX_CHARS).text : null,
        profiles: person.social_urls ?? [],
        websites: person.website_urls ?? [],
      };
    } catch (error) {
      this.logger.warn(`Context.dev people enrich request error: ${String(error)}`);
      return this.toolError('lookupPerson', error);
    }
  }

  private webPage(url: string, content: string): Record<string, unknown> {
    const { text, truncated } = this.truncate(content, PAGE_CONTENT_MAX_CHARS);
    return {
      type: 'web_page',
      url,
      content: text,
      ...(truncated ? { truncated: true, truncatedAt: PAGE_CONTENT_MAX_CHARS } : {}),
    };
  }

  private contextDev(
    path: string,
    body: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<{ ok: boolean; status: number; payload: Record<string, unknown> }> {
    return this.post(`${CONTEXT_DEV_URL}${path}`, this.contextDevKey, body, timeoutMs);
  }

  private async post(
    url: string,
    apiKey: string | undefined,
    body: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<{ ok: boolean; status: number; payload: Record<string, unknown> }> {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: response.ok, status: response.status, payload };
  }

  private truncate(value: string, maxChars: number): { text: string; truncated: boolean } {
    if (value.length <= maxChars) return { text: value, truncated: false };
    return { text: `${value.slice(0, maxChars)}…`, truncated: true };
  }

  private normalizeToolArgs(args: unknown): Record<string, unknown> {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      return args as Record<string, unknown>;
    }
    return {};
  }

  private toolError(
    toolName: string,
    error: unknown,
    httpStatus?: number,
  ): Record<string, unknown> {
    return buildToolErrorEnvelope({
      integrationType: 'web_search',
      integrationName: 'Web Search',
      toolName,
      httpStatus,
      message: this.errorMessage(error),
    });
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.name === 'TimeoutError' || error.name === 'AbortError'
        ? 'The web request timed out.'
        : error.message;
    }
    if (typeof error === 'string' && error.trim()) return error;
    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>;
      if (typeof record.message === 'string' && record.message.trim()) return record.message;
      if (typeof record.error === 'string' && record.error.trim()) return record.error;
    }
    return 'The web search provider returned an error while running this tool.';
  }
}
