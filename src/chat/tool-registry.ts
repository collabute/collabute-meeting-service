import { TOOL_GROUPS, type ChatIntent } from './chat.types';
import { getToolRisk, type ToolRisk } from './tool-risk';
import { getToolIntegrationMeta } from './tool-authorization';
import type { ToolDefinition } from '../ai/vercel-ai.service';
import { isConnectorToolName } from '../common/clients/mcp-connector-tools';

/**
 * A searchable description of a single tool, derived from existing structures
 * (the tool's own description, TOOL_GROUPS for domain, tool-risk for risk, and
 * tool-authorization for integration metadata). It is built per-request from the
 * already-authorized tool dict, so disconnected/forbidden tools never appear.
 */
export interface ToolRegistryEntry {
  name: string;
  description: string;
  domain: ChatIntent;
  risk: ToolRisk;
  /** Comma-separated top-level parameter names, for load_tools result hints. */
  paramsHint: string;
  requiredIntegration?: 'slack' | 'vercel' | 'github' | 'linear' | 'posthog' | 'notion' | 'gmail';
  requiredFeature?: 'insights' | 'vercelBilling';
}

export type ToolRegistry = ToolRegistryEntry[];

export interface ToolSearchResult {
  name: string;
  description: string;
  domain: ChatIntent;
  risk: ToolRisk;
}

const META_TOOL_NAMES = new Set(['search_tools', 'load_tools']);

// Reverse index: tool name -> its primary domain (first matching TOOL_GROUPS bucket).
function buildDomainIndex(): Map<string, ChatIntent> {
  const index = new Map<string, ChatIntent>();
  for (const [intent, names] of Object.entries(TOOL_GROUPS) as [ChatIntent, string[]][]) {
    if (intent === 'general') continue;
    for (const name of names) {
      if (!index.has(name)) index.set(name, intent);
    }
  }
  return index;
}

const DOMAIN_INDEX = buildDomainIndex();

function summarizeParams(schema: ToolDefinition['inputSchema']): string {
  try {
    const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape;
    if (shape && typeof shape === 'object') {
      const keys = Object.keys(shape);
      return keys.length ? keys.join(', ') : 'no parameters';
    }
  } catch {
    // best-effort only
  }
  return '';
}

/**
 * Build a registry from the already-authorized tool dict. Meta-tools are excluded
 * (the model always has them). Connection/permission gating is inherited because
 * the input dict has already passed filterAuthorizedTools.
 */
export function buildToolRegistry(authorizedTools: Record<string, ToolDefinition>): ToolRegistry {
  const registry: ToolRegistry = [];
  for (const [name, def] of Object.entries(authorizedTools)) {
    if (META_TOOL_NAMES.has(name)) continue;
    registry.push({
      name,
      description: def.description,
      // Connector tools (Linear) are listed per user, so they are not in
      // TOOL_GROUPS; they belong with tasks.
      domain: DOMAIN_INDEX.get(name) ?? (isConnectorToolName(name) ? 'task' : 'general'),
      risk: getToolRisk(name),
      paramsHint: summarizeParams(def.inputSchema),
      ...getToolIntegrationMeta(name),
    });
  }
  return registry;
}

/** Distinct domains present in the registry, used for the system-prompt capability index. */
export function registryDomains(registry: ToolRegistry): ChatIntent[] {
  const seen = new Set<ChatIntent>();
  for (const entry of registry) seen.add(entry.domain);
  return [...seen];
}

export function findRegistryEntry(
  registry: ToolRegistry,
  name: string,
): ToolRegistryEntry | undefined {
  return registry.find((entry) => entry.name === name);
}

function tokenize(value: string): string[] {
  return (
    value
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.filter((token) => token.length >= 2) ?? []
  );
}

function truncate(value: string, max = 160): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Keyword/substring search over name + description + domain + integration.
 * Backend-agnostic signature: a semantic ranker can replace the body later
 * without changing callers. When a `domain` filter is supplied, all tools in
 * that domain are returned (ranked) so the model can browse a domain.
 */
export function searchToolRegistry(
  registry: ToolRegistry,
  query: string,
  domain?: ChatIntent,
  limit = 8,
): ToolSearchResult[] {
  const pool = domain ? registry.filter((entry) => entry.domain === domain) : registry;
  const queryTokens = tokenize(query);

  const scored = pool.map((entry) => {
    const haystack =
      `${entry.name} ${entry.description} ${entry.domain} ${entry.requiredIntegration ?? ''}`.toLowerCase();
    const haystackTokens = new Set(tokenize(haystack));
    let score = 0;
    for (const token of queryTokens) {
      if (haystackTokens.has(token)) score += 2;
      else if (haystack.includes(token)) score += 1;
    }
    if (queryTokens.includes(entry.domain)) score += 2;
    if (entry.requiredIntegration && queryTokens.includes(entry.requiredIntegration)) score += 2;
    return { entry, score };
  });

  const ranked = scored.sort((a, b) => b.score - a.score);
  // With a domain filter, return the domain's tools even on a weak query.
  const filtered = domain ? ranked : ranked.filter((item) => item.score > 0);

  return filtered.slice(0, limit).map(({ entry }) => ({
    name: entry.name,
    description: truncate(entry.description),
    domain: entry.domain,
    risk: entry.risk,
  }));
}
