/**
 * Runs chat turns through the real ChatService.streamChat and the real model,
 * with every service the agent would call replaced by a stub. Tool definitions
 * (names, descriptions, schemas) are the real ones, so the model sees what it
 * sees in production; only their `execute` is swapped for a fixture.
 *
 * Unlike run-evals.ts, nothing here stands in for the model: a case passes or
 * fails on what the model actually did.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { VercelAiService, type ToolDefinition } from '../../../ai/vercel-ai.service';
import { withRequestTimeZone } from '../../../common/time-zone/request-time-zone';
import { ChatService } from '../../chat.service';
import type { ChatMessageInput, ChatStreamEvent, UserContext } from '../../chat.types';
import { buildVoiceMessage } from '../../voice-turn.helpers';
import { buildScheduledRunPrompt } from '../../../inngest/workflows/schedule.workflow';
import { fixtureFor } from './replay-fixtures';
import type { ReplayCase, ReplayEnvironment, ReplayOutcome } from './replay.types';

const USER: UserContext = {
  userId: 'user_replay',
  userName: 'Sam Carter',
  userEmail: 'sam@example.com',
  organizationId: 'org_replay',
  organizationName: 'Northwind',
  role: 'admin',
};

/**
 * What the gateway's memory returns for a real account, in shape and weight:
 * the company's topics, what is "remembered about this user", the behaviour
 * preferences from their settings, and an index of saved notes. The content is
 * made up, but the mix is the one seen on a real account on 12 Nov 2026: most
 * of what is remembered is how the user likes their scheduled briefs, saved
 * again and again (the lines follow the app's own scheduled-run prompt, which
 * is what gets saved), and proactivity is set to high. An agent that reads that as
 * instructions for every message answers "hey wassup" with an attention
 * brief; one that sees an empty memory does not, which hid it from the first
 * version of these replays.
 */
const NOW_ISO = '2026-11-11T08:00:00.000Z';
const BRIEF_PREFERENCES = [
  'For the daily organizational attention brief, prefer a concise, action-oriented executive report that prioritizes high-impact items, explains why each matters, recommends next actions, flags unowned work, missed follow-ups, blockers, conflicting signals, and decisions needed, and ends with a “What may be missing” section. Do not invent facts; clearly identify information that was unavailable to verify.',
  'Sam prefers pre-meeting briefs that are concise and phone-friendly, written in a sharp, warm teammate voice. Lead with the most important point, use a specific headline, prioritize actionable items, and avoid process narration, section labels, sign-offs, and unnecessary padding.',
  'For organizational attention briefs, prefer a concise, action-oriented executive report that prioritizes the highest-impact issues, explains why each matters, recommends a next action, flags unowned work, missed follow-ups, blockers, conflicting signals, and decisions needed. Do not invent facts; clearly state when information was unavailable.',
  'For executive briefs, use a concise, phone-friendly, warm and direct teammate voice. Prioritize only the highest-impact items; explain why each matters and give a recommended next action. Call out unowned work, missed follow-ups, blockers and decisions needed when supported by evidence.',
  'For scheduled automation, prefer read-only tools; make changes only when auto-execution is enabled and the user explicitly authorized the write.',
  'Do not create tasks, events, or routines unless Sam explicitly asks.',
];
const WORKSPACE_MEMORY = {
  systemPromptAddendum: [
    '# Organizational Memory',
    '',
    '## Organization Context',
    'Terminology: Pricing Review, Q1 Roadmap, Customer Interview Goal, Team Engagement Survey',
    'Active topics: Pricing Review, Q1 Roadmap, Customer Interview Goal, Team Engagement Survey',
    '',
    'Remembered about this user:',
    ...BRIEF_PREFERENCES.map((line) => `- ${line}`),
    '- Sam wants reports delivered in the chat itself, not only as a file link.',
    '- Northwind is preparing a pricing change for January and a mobile app launch in Q1.',
    '',
    '# User AI Behavior Preferences',
    'Use these explicit user preferences to tune response behavior. They do not override action safety, confirmation, permission, or trust policies.',
    '- Proactivity: high. Proactively surface useful next steps and risks when they are relevant.',
    '- Response style: concise. Prefer short, direct answers unless detail is necessary.',
    '- Role-specific AI focus: prioritize pre meeting briefing, post meeting share, meeting quality, task triage, stale task detection, decision to task, weekly digest when choosing what to emphasize. Do not ignore other relevant work.',
  ].join('\n'),
  structuredContext: {
    orgContext: {
      commonTopics: [
        'Pricing Review',
        'Q1 Roadmap',
        'Customer Interview Goal',
        'Team Engagement Survey',
      ],
      terminology: ['Pricing Review', 'Q1 Roadmap', 'Customer Interview Goal'],
      priorityBias: 'neutral',
    },
  },
  confidence: 0.6,
  sources: ['behavior_profile', 'agent_memory'],
  memories: [
    ...BRIEF_PREFERENCES.map((content, index) => ({
      id: `mem_brief_${index}`,
      type: 'preference',
      source: 'inferred',
      confidence: 0.8,
      content,
      createdAt: NOW_ISO,
      lastReferencedAt: NOW_ISO,
    })),
    {
      id: 'mem_1',
      type: 'preference',
      source: 'user_explicit',
      confidence: 1,
      content: 'Sam wants reports delivered in the chat itself, not only as a file link.',
      createdAt: NOW_ISO,
      lastReferencedAt: NOW_ISO,
    },
    {
      id: 'mem_2',
      type: 'context',
      source: 'user_explicit',
      confidence: 1,
      content:
        'Sam asked for a detailed report on the meeting "Pricing Review" of 10 November 2026, with the important parts of the transcript.',
      createdAt: NOW_ISO,
      lastReferencedAt: NOW_ISO,
    },
    {
      id: 'mem_3',
      type: 'decision',
      source: 'inferred',
      confidence: 0.8,
      content: 'Northwind is preparing a pricing change for January and a mobile app launch in Q1.',
      createdAt: NOW_ISO,
      lastReferencedAt: NOW_ISO,
    },
  ],
  userContext: null,
  memoryIndex: {
    entries: BRIEF_PREFERENCES.map((content, index) => ({
      name: `brief-preference-${index + 1}`,
      description: `${content.slice(0, 150)}…`,
      type: 'preference',
    })),
    text: '',
    total: 120,
    truncated: true,
  },
};

/**
 * The memory a replayed turn sees. REPLAY_MEMORY_FILE points at a JSON file
 * with a real gateway response (never committed: it is a person's memory), to
 * replay a turn the way one account saw it.
 */
function replayMemory(): unknown {
  const file = process.env.REPLAY_MEMORY_FILE;
  return file ? JSON.parse(readFileSync(file, 'utf8')) : WORKSPACE_MEMORY;
}

const DEFAULT_ENVIRONMENT: Required<ReplayEnvironment> = {
  timeZone: 'Asia/Dubai',
  calendarConnected: true,
  chromeConnected: false,
  macAgents: false,
  macControl: false,
  hasMeetings: true,
  runningMacJob: null,
};

/** How long to wait for work the service starts after the reply is sent. */
const POST_STREAM_SETTLE_MS = 1500;

type Counter = { modelCalls: number; kinds: string[]; logs: string[]; modelInput?: string };

/**
 * Counts requests to the model per replayed turn. Every model call the
 * service makes (the answer's rounds, the classifier, follow-up suggestions,
 * memory extraction) is one HTTP request, and cases run side by side, so the
 * count is kept in the async context of the turn that made it.
 */
const turnCounter = new AsyncLocalStorage<Counter>();
const realFetch = globalThis.fetch;
globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
  const target = args[0];
  const url =
    typeof target === 'string' ? target : target instanceof URL ? target.href : target.url;
  const counter = turnCounter.getStore();
  if (counter && url.includes('openrouter.ai')) {
    counter.modelCalls += 1;
    counter.kinds.push(describeModelCall(args[1]?.body));
    counter.modelInput ??= lastUserMessageOf(args[1]?.body);
  }
  return realFetch(...args);
}) as typeof fetch;

/** The text of the last user message in a request that carries tools (the answer's own). */
function lastUserMessageOf(body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined;
  try {
    const request = JSON.parse(body) as {
      tools?: unknown[];
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    if (!request.tools?.length) return undefined;
    const last = [...(request.messages ?? [])].reverse().find((message) => message.role === 'user');
    if (!last) return undefined;
    if (typeof last.content === 'string') return last.content;
    return (Array.isArray(last.content) ? last.content : [])
      .map((part) => (part as { text?: unknown }).text)
      .filter((text): text is string => typeof text === 'string')
      .join('\n');
  } catch {
    return undefined;
  }
}

/** "answer" for a call that carries tools, else the first words of its prompt. */
function describeModelCall(body: unknown): string {
  if (typeof body !== 'string') return 'unknown';
  try {
    const request = JSON.parse(body) as {
      tools?: unknown[];
      messages?: Array<{ content?: unknown }>;
    };
    if (request.tools?.length) return 'answer';
    const first = request.messages?.[0]?.content;
    // OpenRouter requests carry content as parts: name the call by its text.
    const part = Array.isArray(first) ? (first[0] as { text?: unknown } | undefined) : undefined;
    const text =
      typeof first === 'string'
        ? first
        : typeof part?.text === 'string'
          ? part.text
          : JSON.stringify(first ?? '');
    return text.replace(/\s+/g, ' ').slice(0, 60);
  } catch {
    return 'unknown';
  }
}

/** Drops routine logging; warnings and errors are kept with the turn that caused them. */
const quietLogger = {
  log: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  warn: (message: unknown) => {
    turnCounter.getStore()?.logs.push(`warn: ${String(message).slice(0, 300)}`);
  },
  error: (message: unknown) => {
    turnCounter.getStore()?.logs.push(`error: ${String(message).slice(0, 300)}`);
  },
};

const resolved =
  <T>(value: T) =>
  async (): Promise<T> =>
    value;

/**
 * A stub that answers any method it wasn't given with a rejection naming the
 * method, so a code path the harness doesn't cover fails loudly instead of
 * quietly returning nothing.
 */
function stub<T extends Record<string, unknown>>(name: string, members: T): T {
  return new Proxy(members, {
    get(target, key) {
      if (key in target || typeof key === 'symbol' || key === 'then') {
        return target[key as keyof T];
      }
      return () => {
        throw new Error(`replay harness: ${name}.${String(key)} is not stubbed`);
      };
    },
  });
}

function createAiService(): VercelAiService {
  const config = new ConfigService({
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? '',
    // No POSTHOG key: replay runs must not show up as production traces.
  });
  const ai = new VercelAiService(config);
  (ai as unknown as { logger: typeof quietLogger }).logger = quietLogger;
  return ai;
}

function createService(environment: Required<ReplayEnvironment>): ChatService {
  // Same construction the unit specs use: the prototype with fields set by hand.
  const service = Object.create(ChatService.prototype) as Record<string, unknown>;
  const memory = new Map<string, unknown>();

  service.logger = quietLogger;
  service.aiService = createAiService();
  service.analytics = stub('analytics', {
    createTrace: () => ({
      id: 'trace_replay',
      generation: () => ({ end: () => undefined }),
      span: () => ({ end: () => undefined }),
      update: () => undefined,
      end: () => undefined,
    }),
    flush: resolved(undefined),
    captureCustomEvent: () => undefined,
    captureEvent: () => undefined,
  });
  // An in-memory Redis, so scope memory and history behave as in production.
  service.redis = stub('redis', {
    isAvailable: () => true,
    get: async (key: string) => (memory.get(key) as string | undefined) ?? null,
    set: async (key: string, value: string) => {
      memory.set(key, value);
    },
    getJSON: async (key: string) => memory.get(key) ?? null,
    setJSON: async (key: string, value: unknown) => {
      memory.set(key, value);
    },
    setIfNotExists: async (key: string, value: string) => {
      if (memory.has(key)) return false;
      memory.set(key, value);
      return true;
    },
    del: async (key: string) => {
      memory.delete(key);
    },
    exists: async (key: string) => memory.has(key),
    expire: resolved(undefined),
    lrange: resolved([]),
    evalScript: resolved(null),
  });
  service.gatewayMemory = stub('gatewayMemory', {
    getMemory: resolved(replayMemory()),
    getFolderInstructions: resolved([]),
    storeMemories: resolved({ success: true, stored: 0 }),
    recordTrustOutcome: resolved(undefined),
  });
  service.fileProcessing = stub('fileProcessing', {
    isSupportedFileType: () => false,
    extractText: resolved(''),
  });
  service.webSearchClient = stub('webSearchClient', { buildWebSearchTools: () => ({}) });
  service.mcpToolBridge = stub('mcpToolBridge', {
    getPosthogStatus: resolved({ isConnected: false, status: 'disconnected' }),
    getNotionStatus: resolved({ isConnected: false }),
    listPosthogProjects: resolved([]),
    buildPosthogTools: () => ({}),
    buildGithubTools: () => ({}),
    buildNotionTools: () => ({}),
    buildGmailTools: () => ({}),
    buildConnectorTools: () => ({}),
    buildMemoryTools: () => ({}),
    listConnectorTools: resolved([]),
    listMemoryTools: resolved([]),
  });
  service.runService = stub('runService', {
    createRun: resolved({ id: 'run_replay' }),
    updateRouting: resolved(undefined),
    updateStatus: resolved(undefined),
    updateMetadata: resolved(undefined),
    finalizeRun: resolved(undefined),
    appendEvidence: resolved(undefined),
  });
  service.homeChatHistory = stub('homeChatHistory', {
    appendTurn: resolved(undefined),
    sessionExists: resolved(false),
    getSessionMessages: resolved([]),
  });
  service.chatArtifacts = stub('chatArtifacts', { listForConversation: resolved([]) });
  service.browserProfile = stub('browserProfile', { load: resolved(null) });
  service.agentJobs = stub('agentJobs', {
    listForUser: resolved(
      environment.runningMacJob
        ? [
            {
              id: 'job_replay',
              title: environment.runningMacJob,
              executor: 'mac_app',
              status: 'running',
              updatedAt: new Date(),
              finishedAt: null,
            },
          ]
        : [],
    ),
  });
  service.scheduleClient = stub('scheduleClient', { isAvailable: () => false });
  service.prepReports = stub('prepReports', { findByMeeting: resolved(null) });
  service.bookingActions = stub('bookingActions', { listConnections: resolved([]) });
  service.browserExtension = stub('browserExtension', {
    isOnline: resolved(environment.chromeConnected),
    emitter: () => () => undefined,
  });
  service.macAgents =
    environment.macAgents || environment.macControl
      ? stub('macAgents', {
          available: resolved(
            environment.macAgents
              ? {
                  agents: [
                    { id: 'claude', version: '2.0.0', signedIn: true },
                    { id: 'codex', version: '0.50.0', signedIn: true },
                  ],
                  projects: [{ name: 'northwind-web', repo: 'northwind/web' }],
                  computerUse: true,
                }
              : null,
          ),
          macControl: resolved(
            environment.macControl
              ? {
                  socketId: 'socket_replay',
                  capability: { version: 1, accessibility: true, screenRecording: true },
                }
              : null,
          ),
        })
      : undefined;
  service.macAgentJobs = environment.macAgents ? stub('macAgentJobs', {}) : undefined;

  // Injected in production, and some tools are only offered when they are.
  // Their methods are never reached: every tool's execute is a fixture.
  for (const name of [
    'calendarService',
    'gmailService',
    'meetingsService',
    'transcriptStore',
    'vercelMcp',
    'clientToolBridge',
    'artifactGeneration',
    'caldavWrites',
    'actionDispatcher',
    'websocket',
  ]) {
    service[name] = stub(name, {});
  }
  service.cloudBrowser = stub('cloudBrowser', { isAvailable: () => false });
  // No inbox in a replay, so a scheduled run can't message anyone.
  service.inboxClient = stub('inboxClient', { isAvailable: () => false });

  // Connection checks that would reach other services. They are module
  // functions (chat-connections.ts) that call these clients, so the clients
  // answer: nothing connected.
  service.vercelMcp = stub('vercelMcp', {
    getConnectionStatus: resolved({ isConnected: false }),
  });

  return service as unknown as ChatService;
}

/** The stubbed service on its own, for looking at what it would offer the model. */
export function createServiceForInspection(environment: Required<ReplayEnvironment>): ChatService {
  return createService(environment);
}

/** Real tool definitions, fixture results. */
function withFixtureTools(service: ChatService, environment: Required<ReplayEnvironment>): void {
  const target = service as unknown as {
    buildTools: (...args: unknown[]) => Record<string, ToolDefinition>;
  };
  const realBuildTools = ChatService.prototype['buildTools' as keyof ChatService] as unknown as (
    ...args: unknown[]
  ) => Record<string, ToolDefinition>;
  target.buildTools = (...args: unknown[]) => {
    const tools = realBuildTools.apply(service, args);
    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [
        name,
        {
          ...tool,
          execute: async (input: unknown) =>
            fixtureFor(name, (input ?? {}) as Record<string, unknown>, environment),
        } as ToolDefinition,
      ]),
    );
  };
}

/**
 * What the desktop app appends to every typed message (OPENMOJI_RESPONSE_STYLE_HINT
 * in collabute-desktop, wrapped in an [assistant_hint] block by use-chat.ts).
 * The model behaves differently with it, so typed replays carry it too.
 */
const DESKTOP_STYLE_HINT = [
  "Format responses for Collabute's desktop UI using clean, restrained Markdown:",
  '- Keep headings short. Prefer ## and ###; do not use # headings.',
  '- Use visual markers sparingly: at most one marker on a section heading and no more than four in a response.',
  '- Use only these approved markers when they add meaning: 🔴 critical, 🟠 high priority, 🟡 needs attention, 🟢 on track, ✅ complete, ⚠️ warning, 💡 idea, ✨ highlight, 🚧 blocked, 📌 priority, 🎯 goal, 📋 tasks, 🔍 review.',
  '- Do not use any other emoji or decorative emoji strings.',
  '- Use tables only when they make a comparison or mapping materially clearer. Keep tables concise and preferably to four columns or fewer.',
  '- Prefer short paragraphs and focused lists over dense blocks of text.',
].join('\n');

/**
 * Result types the desktop app turns into a card (roles "answer" and "hitl"
 * in its artifact-registry.ts). Every other result is evidence for the model
 * and shows only as a progress line. A meeting summary marked as not matching
 * the subject is hidden too (artifact-filter.ts).
 */
const CARD_RESULT_TYPES: ReadonlySet<string> = new Set([
  'meeting_summary',
  'vercel_deployment_status',
  'vercel_build_log_summary',
  'vercel_runtime_incident_summary',
  'vercel_billing_summary',
  'generated_file',
  'task_suggestions',
  'task_preview',
  'bulk_task_preview',
  'calendar_event_preview',
  'booking_action_preview',
  'booking_reschedule_link',
  'schedule_preview',
  'email_preview',
  'notion_page_preview',
  'connector_action_preview',
  'company_brain_preview',
  'implementation_preview',
  'connect_prompt',
  'vercel_project_selection',
  'disambiguation_prompt',
]);

function showsAsCard(result: { type?: unknown; matchedSubject?: unknown }): boolean {
  if (typeof result.type !== 'string' || !CARD_RESULT_TYPES.has(result.type)) return false;
  return !(result.type === 'meeting_summary' && result.matchedSubject === false);
}

function messageFor(replayCase: ReplayCase): string {
  if (replayCase.scheduled) {
    return buildScheduledRunPrompt({
      scheduleName: replayCase.scheduled.name,
      schedulePrompt: replayCase.message,
      trustMode: 'ask_first',
      timezone: DEFAULT_ENVIRONMENT.timeZone,
      readerName: USER.userName,
    });
  }
  if (!replayCase.spoken) {
    return `${replayCase.message}\n\n[assistant_hint]\n${DESKTOP_STYLE_HINT}\n[/assistant_hint]`;
  }
  return buildVoiceMessage({
    transcript: replayCase.message,
    context: { appName: replayCase.spoken.appName },
  } as Parameters<typeof buildVoiceMessage>[0]);
}

export async function runReplayCase(replayCase: ReplayCase): Promise<ReplayOutcome> {
  const environment = { ...DEFAULT_ENVIRONMENT, ...replayCase.environment };
  const counter: Counter = { modelCalls: 0, kinds: [], logs: [] };
  const service = createService(environment);
  withFixtureTools(service, environment);

  const input: ChatMessageInput = {
    message: messageFor(replayCase),
    history: replayCase.history,
    // Mac control is offered only to requests from the desktop app.
    ...(environment.macControl ? { clientCapabilities: { mac: { version: 1 } } } : {}),
  } as ChatMessageInput;

  const outcome: ReplayOutcome = {
    response: '',
    reasoning: '',
    toolCalls: [],
    toolArgs: [],
    resultTypes: [],
    cardTypes: [],
    steps: [],
    modelCalls: 0,
    modelCallKinds: [],
    logs: [],
    modelInput: '',
    timeline: [],
    durationMs: 0,
    error: undefined,
    routing: undefined,
  };

  const startedAt = Date.now();
  await turnCounter.run(counter, () =>
    withRequestTimeZone(environment.timeZone, async () => {
      const stream = service.streamChat(
        input,
        USER,
        replayCase.spoken
          ? ({ spoken: true } as never)
          : replayCase.scheduled
            ? ({ unattended: true, scheduledRun: { inboxDelivery: true } } as never)
            : undefined,
      ) as AsyncGenerator<ChatStreamEvent>;
      for await (const event of stream) {
        const at = `${Date.now() - startedAt}ms`;
        if (event.type !== 'chunk' && event.type !== 'reasoning') {
          const name = event.toolCall?.name ?? event.toolResult?.name;
          outcome.timeline.push(`${at} ${event.type}${name ? ` ${name}` : ''}`);
        } else if (!outcome.timeline.at(-1)?.endsWith(` ${event.type}…`)) {
          // The first of a run of text or thinking deltas.
          outcome.timeline.push(`${at} ${event.type}…`);
        }
        switch (event.type) {
          case 'chunk':
            outcome.response += event.content ?? '';
            break;
          case 'reasoning':
            outcome.reasoning += event.content ?? '';
            break;
          case 'tool_call':
            if (event.toolCall?.name) {
              outcome.toolCalls.push(event.toolCall.name);
              outcome.toolArgs.push(JSON.stringify(event.toolCall.arguments ?? {}));
            }
            break;
          case 'tool_result': {
            const result = event.toolResult?.result as
              | { type?: unknown; matchedSubject?: unknown }
              | undefined;
            if (typeof result?.type === 'string') {
              outcome.resultTypes.push(result.type);
              if (showsAsCard(result)) outcome.cardTypes.push(result.type);
            }
            break;
          }
          case 'step': {
            const step = (event as { step?: { id?: string; status?: string; detail?: string } })
              .step;
            if (step?.id === 'classify_or_route' && step.status === 'complete') {
              outcome.routing = step.detail;
            }
            if (step?.id) outcome.steps.push(`${step.id}:${step.status}`);
            break;
          }
          case 'error':
            outcome.error = event.error;
            break;
          default:
            break;
        }
      }
    }),
  );
  outcome.durationMs = Date.now() - startedAt;
  // Work that starts once the reply is out (memory extraction) is part of the turn's cost.
  await new Promise((resolve) => setTimeout(resolve, POST_STREAM_SETTLE_MS));
  outcome.modelCalls = counter.modelCalls;
  outcome.modelCallKinds = counter.kinds;
  outcome.logs = counter.logs;
  outcome.modelInput = counter.modelInput ?? '';
  return outcome;
}
