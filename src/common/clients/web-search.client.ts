import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { ToolDefinition } from '../../ai';
import { buildToolErrorEnvelope } from './tool-error-envelope';

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';
const REQUEST_TIMEOUT_MS = 15_000;
const SNIPPET_MAX_CHARS = 600;
const ANSWER_MAX_CHARS = 1_500;
const PAGE_CONTENT_MAX_CHARS = 8_000;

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

/**
 * Web search tools for the chat agent, backed by the Tavily API.
 *
 * Unlike the MCP bridge integrations (PostHog/Notion), web search needs no
 * per-user connection — availability is gated solely on TAVILY_API_KEY being
 * configured for the environment. When the key is absent the tools simply do
 * not exist (graceful degradation, same philosophy as the rest of the service).
 */
@Injectable()
export class WebSearchClient {
  private readonly logger = new Logger(WebSearchClient.name);
  private readonly apiKey: string | undefined;
  private warnedUnavailable = false;

  constructor(private readonly config: ConfigService) {
    this.apiKey = this.config.get<string>('TAVILY_API_KEY');
  }

  buildWebSearchTools(): Record<string, ToolDefinition> {
    if (!this.apiKey) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.logger.warn(
          'TAVILY_API_KEY is not configured — web search tools are disabled for the chat agent.',
        );
      }
      return {};
    }

    return {
      webSearch: {
        description:
          'Search the public web for current, external information — news, documentation, ' +
          'competitor info, prices, library versions, or anything not available in the ' +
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
          'returned by webSearch). Use for reading documentation, articles, or pages the ' +
          'user links. Not for Vercel deployment URLs (use fetchVercelUrl) or workspace content.',
        inputSchema: z.object({
          url: z.string().url().describe('The public web page URL to fetch'),
        }),
        execute: async (args: unknown) => this.executeFetchWebPage(args),
      },
    };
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

    try {
      const { ok, status, payload } = await this.post(TAVILY_SEARCH_URL, {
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
    const { url } = this.normalizeToolArgs(args) as { url?: string };

    try {
      const { ok, status, payload } = await this.post(TAVILY_EXTRACT_URL, { urls: [url] });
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

      const { text, truncated } = this.truncate(extracted.raw_content ?? '', PAGE_CONTENT_MAX_CHARS);
      return {
        type: 'web_page',
        url: extracted.url ?? url,
        content: text,
        ...(truncated ? { truncated: true, truncatedAt: PAGE_CONTENT_MAX_CHARS } : {}),
      };
    } catch (error) {
      this.logger.warn(`Tavily extract request error: ${String(error)}`);
      return this.toolError('fetchWebPage', error);
    }
  }

  private async post(
    url: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; payload: Record<string, unknown> }> {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

  private toolError(toolName: string, error: unknown, httpStatus?: number): Record<string, unknown> {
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
