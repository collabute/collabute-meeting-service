import type { ToolDefinition, AiPrepareStepFunction } from '../ai';
import {
  buildToolRegistry,
  searchToolRegistry,
  findRegistryEntry,
  registryDomains,
} from './tool-registry';
import { z } from 'zod';
import { TOOL_GROUPS, type ChatIntent } from './chat.types';
import { MAC_AGENT_TOOL_NAMES } from './mac-agent-tools';
import { CLOUD_BROWSER_TOOL_NAMES } from '../agent-sandbox/cloud-browser.tools';
import { FLOW_MEMORY_TOOL_NAMES } from '../common/clients/mcp-memory-tools';
import { buildCoreCapabilityIndex } from './core-system-prompt';
import type { ChatService } from './chat.service';

/**
 * Progressive tool disclosure: the warm-start tools, the search_tools and
 * load_tools meta-tools, the per-step active set, and the capability index
 * the prompt carries. Split out of ChatService.
 */

/** True when the user pressed Take over during one of the previous step's browser calls. */
export function lastStepUserTookOver(steps: ReadonlyArray<unknown> | undefined): boolean {
  const last = steps?.[steps.length - 1] as
    | { toolResults?: ReadonlyArray<{ toolName?: string; output?: unknown }> }
    | undefined;
  return (
    last?.toolResults?.some(
      (result) =>
        (result.output as { error?: { code?: unknown } } | null)?.error?.code === 'USER_TOOK_OVER',
    ) ?? false
  );
}

/** True when the previous step's browserFill reported a Next/Continue button. */
export function lastStepFilledPageWithNext(steps: ReadonlyArray<unknown> | undefined): boolean {
  const last = steps?.[steps.length - 1] as
    | { toolResults?: ReadonlyArray<{ toolName?: string; output?: unknown }> }
    | undefined;
  return (
    last?.toolResults?.some(
      (result) =>
        result.toolName === 'browserFill' &&
        typeof (result.output as { nextStep?: unknown } | null)?.nextStep === 'string',
    ) ?? false
  );
}

/**
 * Progressive disclosure (best-practice agentic tool calling).
 *
 * Registers the FULL authorized tool set with the model, but only exposes a
 * small warm-start subset on the first step plus two always-active meta-tools
 * (`search_tools` / `load_tools`). The model can discover and activate any other
 * tool on demand — so it is never blind to its capabilities — while prompt size
 * stays bounded because `activeTools` controls what is serialized into the prompt.
 *
 * `load_tools` records names into a per-turn mutable set that `prepareStep` reads
 * before each subsequent step to widen the active set. All tools remain wrapped by
 * `wrapWithSpan` (auth/rate-limit/sanitize/trace) regardless of how they activate.
 */
export function buildDynamicToolingContext(
  svc: ChatService,
  allTools: Record<string, ToolDefinition>,
  warmStartNames: string[],
  options: { restrictToWarmStart?: boolean; coreRoute?: boolean } = {},
): {
  tools: Record<string, ToolDefinition>;
  activeTools: string[];
  prepareStep: AiPrepareStepFunction;
  warmStartTools: Record<string, ToolDefinition>;
  capabilityIndex: string;
} {
  const restrictToWarmStart = options.restrictToWarmStart === true;
  const registry = buildToolRegistry(allTools);
  const activatedSet = new Set<string>();
  const META = restrictToWarmStart ? [] : ['search_tools', 'load_tools'];

  const searchTool: ToolDefinition = {
    description:
      'Discover tools available for this request that are not already active. Call this ' +
      'whenever the user needs a capability your active tools do not cover (Gmail emails, Linear issues, ' +
      'GitHub repos/PRs/issues, Vercel deployments/billing, PostHog analytics, Notion pages/databases, ' +
      'Calendly/Cal.com bookings, scheduled routines, creating files/PDFs/Word docs/images, meetings, calendar, ' +
      "company brain, product insights, people/web search, websites in the user's Chrome, or Mac agents). Returns " +
      'matching tool names with one-line descriptions and their domain. Matching tools are ' +
      'activated automatically — call them on your next step. load_tools is optional if you ' +
      'need extra names. Only tools connected and permitted for this workspace appear.' +
      (options.coreRoute
        ? ' Do not call this to double-check something "Your setup" says cannot be done ' +
          '(reading, searching, or messaging Slack): answer that it is not possible.'
        : ''),
    inputSchema: z.object({
      query: z
        .string()
        .min(1)
        .describe(
          'What you want to do, in a few words (e.g. "create a linear issue", "list vercel deployments")',
        ),
      domain: z
        .string()
        .optional()
        .describe(
          `Optional domain filter: ${Object.keys(TOOL_GROUPS)
            .filter((d) => d !== 'general')
            .join(', ')}`,
        ),
    }),
    execute: async (args: unknown) => {
      const { query, domain } = (args ?? {}) as { query?: string; domain?: string };
      const domainFilter = domain && domain in TOOL_GROUPS ? (domain as ChatIntent) : undefined;
      const results = searchToolRegistry(registry, String(query ?? ''), domainFilter);
      for (const result of results) {
        activatedSet.add(result.name);
      }
      return {
        type: 'tool_search',
        tools: results,
        hint:
          results.length > 0
            ? 'These tools are now active — call them directly on your next step.'
            : 'No matching tools — try a different query/domain, or that capability is not connected.',
      };
    },
  };

  const loadTool: ToolDefinition = {
    description:
      'Activate one or more tools (by exact name from search_tools) so you can call them on ' +
      'your next step. Pass every tool you intend to use. Returns confirmation plus each ' +
      "activated tool's parameters. After this returns, call the tools directly.",
    inputSchema: z.object({
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe('Exact tool names to activate, from search_tools results'),
    }),
    execute: async (args: unknown) => {
      const { names } = (args ?? {}) as { names?: string[] };
      const activated: Array<{ name: string; parameters: string }> = [];
      const rejected: Array<{ name: string; reason: string }> = [];
      for (const name of Array.isArray(names) ? names : []) {
        const entry = findRegistryEntry(registry, name);
        if (!entry) {
          rejected.push({ name, reason: 'unknown_or_unavailable' });
          continue;
        }
        activatedSet.add(name);
        activated.push({ name, parameters: entry.paramsHint || 'see schema' });
      }
      return {
        type: 'tool_load',
        activated,
        rejected,
        hint:
          activated.length > 0
            ? 'These tools are now active — call them directly on your next step.'
            : 'No tools were activated.',
      };
    },
  };

  const tools: Record<string, ToolDefinition> = restrictToWarmStart
    ? { ...allTools }
    : {
        ...allTools,
        search_tools: searchTool,
        load_tools: loadTool,
      };

  const warmStart = warmStartNames.filter((name) => allTools[name]);
  // Every route can hand long work to a background job.
  if (allTools.startBackgroundJob && !warmStart.includes('startBackgroundJob')) {
    warmStart.push('startBackgroundJob');
  }
  // And coding work to the agents on the user's Mac, when it's online.
  for (const name of MAC_AGENT_TOOL_NAMES) {
    if (allTools[name] && !warmStart.includes(name)) warmStart.push(name);
  }
  // Jobs that work on websites get the cloud browser from the first step.
  for (const name of CLOUD_BROWSER_TOOL_NAMES) {
    if (allTools[name] && !warmStart.includes(name)) warmStart.push(name);
  }
  // The prompt lists what Flow remembers and points at memory_read, and the
  // user can ask to remember or forget something on any route.
  if (!restrictToWarmStart) {
    for (const name of FLOW_MEMORY_TOOL_NAMES) {
      if (allTools[name] && !warmStart.includes(name)) warmStart.push(name);
    }
  }
  const warmStartTools: Record<string, ToolDefinition> = {};
  for (const name of warmStart) warmStartTools[name] = allTools[name];

  const activeTools = [...new Set([...warmStart, ...META])];
  const prepareStep: AiPrepareStepFunction = ({ stepNumber, steps }) => ({
    activeTools: [...new Set([...warmStart, ...activatedSet, ...META])],
    ...(restrictToWarmStart
      ? { toolChoice: stepNumber === 0 ? ('required' as const) : ('auto' as const) }
      : {}),
    // A filled page with a Next button continues on the next page. Models
    // tend to stop and summarize here, so the click is not optional.
    ...(allTools.browserClick && lastStepFilledPageWithNext(steps)
      ? { toolChoice: { type: 'tool' as const, toolName: 'browserClick' } }
      : {}),
    // Take over pauses the run; the model would otherwise end the turn and
    // the user would have to say "continue" after moving on.
    ...(allTools.browserWaitForUser && lastStepUserTookOver(steps)
      ? { toolChoice: { type: 'tool' as const, toolName: 'browserWaitForUser' } }
      : {}),
  });

  return {
    tools,
    activeTools,
    prepareStep,
    warmStartTools,
    capabilityIndex: restrictToWarmStart
      ? ''
      : svc.buildCapabilityIndex(registryDomains(registry), options.coreRoute === true),
  };
}

export function buildCapabilityIndex(domains: ChatIntent[], coreRoute = false): string {
  const labels: Record<string, string> = {
    calendar: 'calendar, bookings & scheduled routines',
    meeting: 'meetings, transcripts, notes & company brain',
    task: 'tasks, Linear issues & coding agents',
    vercel: 'Vercel deployments, logs & billing',
    github: 'GitHub repos, issues, PRs, files & Actions',
    posthog: 'PostHog product analytics, funnels & errors',
    notion: 'Notion pages & databases',
    gmail: 'Gmail search, threads, messages & attachments',
    web: 'public web search & people lookup',
    browser: "web pages: read and act on sites in the user's own Chrome",
    artifact: 'creating files (HTML pages, PDFs, Word docs & images)',
    insights: 'product feedback & insights',
    general: 'personal memory, background jobs & Mac agents',
  };
  if (coreRoute) {
    return buildCoreCapabilityIndex([...new Set(domains.map((d) => labels[d] ?? d))]);
  }
  const list = [...new Set(domains.map((d) => labels[d] ?? d))].join(', ');
  return [
    '## Your tools (progressive disclosure)',
    `A few tools for the likely intent are already active. You also have access to these capability domains: ${list}.`,
    'To use a capability that is not already in your active tools, first call `search_tools` ' +
      '(a short query, optionally a domain). Matching tools activate immediately — then call them. ' +
      '`load_tools` is optional for extra names. ' +
      'Never tell the user a capability is unavailable without calling `search_tools` first. ' +
      'Only connected, permitted tools are discoverable.',
  ].join('\n');
}
