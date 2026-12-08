jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'surface-id',
  init: () => () => 'surface-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));
// The follow-up suggestions call the model through generateText; capture what it is sent.
jest.mock('ai', () => ({
  ...jest.requireActual('ai'),
  generateText: jest.fn(),
}));

import { generateText } from 'ai';
import { z } from 'zod';
import type { ToolDefinition } from '../ai';
import { withRequestTimeZone } from '../common/time-zone/request-time-zone';
import { isCoreRoute } from './chat-routing-mode';
import { buildChatEnvironmentSection } from './chat-environment';
import { ChatService } from './chat.service';
import { TOOL_GROUPS, type ChatIntent, type UserContext } from './chat.types';
import type { OrganizationToolSettings } from './tool-authorization';

/**
 * Pins what ChatService hands the model: tool names, descriptions and input
 * schemas in order, the system prompts of both routing modes, the capability
 * index, progress labels and the follow-up prompt. A refactor of
 * chat.service.ts must leave this snapshot unchanged.
 */

type Tools = Record<string, ToolDefinition>;
type Plan = {
  intent: string;
  primaryIntent: string;
  routeReason: string;
  candidateIntents: string[];
  maxSteps: number;
  retryMode: string;
  eligibleToolNames: string[];
  selectedTools: string[];
  detail: string;
};

type SurfaceService = {
  [key: string]: unknown;
  buildTools(
    userContext: UserContext,
    trace?: unknown,
    sessionContext?: Record<string, unknown>,
    authorizationSettings?: OrganizationToolSettings,
  ): Tools;
  planToolsForMessage(
    message: string,
    scope: Record<string, unknown>,
    allTools: Tools,
    mentionedIntegrations?: string[],
    browserCapability?: unknown,
    options?: { coreRoutingAllowed?: boolean },
  ): Promise<Plan>;
  shouldRestrictToWarmStart(message: string, routeReason: string): boolean;
  buildUiToolResult(toolName: string, result: unknown): Record<string, unknown>;
  pickToolsByNames(names: string[], tools: Tools): Tools;
  buildDynamicToolingContext(
    tools: Tools,
    warmStartNames: string[],
    options?: { restrictToWarmStart?: boolean; coreRoute?: boolean },
  ): {
    tools: Tools;
    activeTools: string[];
    warmStartTools: Tools;
    capabilityIndex: string;
  };
  resolveMaxStepsForMessage(
    message: string,
    intent: ChatIntent,
    defaultMaxSteps: number,
    tools: Tools,
  ): number;
  buildSystemPrompt(
    userContext: UserContext,
    tools: Tools,
    evidence?: string | null,
    options?: { spoken?: boolean },
  ): string;
  buildCoreSystemPrompt(
    userContext: UserContext,
    tools: Tools,
    environmentSection: string,
    evidence?: string | null,
    options?: { spoken?: boolean },
  ): string;
  buildCapabilityIndex(domains: ChatIntent[], coreRoute?: boolean): string;
  appendConversationSummaryToSystemPrompt(base: string, summary: unknown): string;
  appendScopeContextToSystemPrompt(base: string, scope: Record<string, unknown>): string;
  appendOpenScheduleToSystemPrompt(base: string, scheduleId?: string): string;
  buildAgentChannelPromptAddendum(source: string, channelContext?: unknown): string;
  buildRetrySystemNote(toolName: string): string;
  getToolProgressLabel(toolName: string, args?: Record<string, unknown>): string;
  tryGenerateFollowUpSuggestions(
    assistantReply: string,
    userMessage: string,
    userContext: UserContext,
    conversationId: string,
    abortSignal?: AbortSignal,
    plainWords?: boolean,
  ): Promise<string[]>;
};

const NOW = new Date('2026-11-12T15:30:00.000Z');

const admin: UserContext = {
  userId: 'user_1',
  userName: 'Ada Admin',
  userEmail: 'ada@example.com',
  organizationId: 'org_1',
  organizationName: 'Acme',
  role: 'admin',
  permissions: ['org:update', 'org:read'],
};

const member: UserContext = {
  userId: 'user_2',
  userName: '',
  userEmail: 'mo@example.com',
  organizationId: 'org_1',
  organizationName: '',
  role: 'member',
  permissions: [],
};

const fullSettings = {
  hasVercelConnected: true,
  hasPosthogConnected: true,
  posthogProjectId: '42',
  posthogProjectName: 'Web',
  hasNotionConnected: true,
  hasInsightsFeature: true,
  hasVercelBillingAccess: true,
  bookingProviders: ['calendly'],
  connectorTools: [
    { toolName: 'linear_list_issues', providerId: 'linear', readOnly: true },
    { toolName: 'prepare_linear_create_issue', providerId: 'linear', readOnly: false },
  ],
  memoryTools: [{ toolName: 'memory_read' }, { toolName: 'memory_write' }],
} as unknown as OrganizationToolSettings;

const bareSettings = {
  hasVercelConnected: false,
  hasPosthogConnected: false,
  hasNotionConnected: false,
  hasInsightsFeature: false,
  hasVercelBillingAccess: false,
  bookingProviders: [],
  connectorTools: [],
  memoryTools: [{ toolName: 'memory_read' }, { toolName: 'memory_write' }],
} as unknown as OrganizationToolSettings;

const fakeTool = (name: string): ToolDefinition => ({
  description: `[fake] ${name}`,
  inputSchema: z.object({ query: z.string().describe(`${name} query`) }),
  execute: async () => ({ ok: true }),
});

const fakeTools = (...names: string[]): Tools =>
  Object.fromEntries(names.map((name) => [name, fakeTool(name)]));

function schemaOf(schema: unknown): unknown {
  try {
    return z.toJSONSchema(schema as z.ZodType, { unrepresentable: 'any', io: 'input' });
  } catch (error) {
    return `unrepresentable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function describeTools(tools: Tools) {
  return Object.entries(tools).map(([name, tool]) => ({
    name,
    keys: Object.keys(tool).sort(),
    description: tool.description,
    inputSchema: schemaOf(tool.inputSchema),
  }));
}

function makeService(): SurfaceService {
  const service = Object.create(ChatService.prototype) as SurfaceService;
  Object.assign(service, {
    logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    redis: {
      isAvailable: jest.fn().mockReturnValue(false),
      getJSON: jest.fn().mockResolvedValue(null),
      setJSON: jest.fn().mockResolvedValue(undefined),
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn().mockResolvedValue(60),
    },
    aiService: {
      isAvailable: jest.fn().mockReturnValue(true),
      generateChatText: jest
        .fn()
        .mockResolvedValue(JSON.stringify({ isCasual: false, intent: 'general' })),
      getLanguageModel: jest.fn().mockReturnValue({ fake: 'model' }),
    },
    mcpToolBridge: {
      buildPosthogTools: jest.fn(() => fakeTools('posthogFakeQuery')),
      buildGithubTools: jest.fn(() => fakeTools('githubFakeIssues')),
      buildNotionTools: jest.fn(() => fakeTools('notionFakeSearch')),
      buildGmailTools: jest.fn(() => fakeTools('gmailFakeSearch')),
      buildConnectorTools: jest.fn((_user: unknown, descriptors: Array<{ toolName: string }>) =>
        fakeTools(...descriptors.map((d) => d.toolName)),
      ),
      buildMemoryTools: jest.fn((_user: unknown, descriptors: Array<{ toolName: string }>) =>
        fakeTools(...descriptors.map((d) => d.toolName)),
      ),
    },
    webSearchClient: { buildWebSearchTools: jest.fn(() => fakeTools('searchWeb')) },
    agentJobs: {},
    macAgentJobs: {},
    cloudBrowser: { isAvailable: jest.fn().mockReturnValue(true) },
    inboxClient: { isAvailable: jest.fn().mockReturnValue(true) },
    artifactGeneration: { createArtifact: jest.fn() },
    clientToolBridge: {},
    websocket: {},
    macAgents: { macControl: jest.fn().mockResolvedValue(null), emitWithAck: jest.fn() },
  });
  return service;
}

const macAgents = {
  agents: [
    { id: 'claude', signedIn: true },
    { id: 'codex', signedIn: false },
  ],
  projects: [{ name: 'desktop', repo: 'collabute/desktop' }],
  preferred: 'claude',
};

const macControl = {
  socketId: 'sock_1',
  capability: { version: 1, accessibility: true, screenRecording: false },
};

const sessionFixtures: Array<{
  name: string;
  user: UserContext;
  session?: Record<string, unknown>;
  settings?: OrganizationToolSettings;
  billing: boolean;
}> = [
  { name: 'no session, no settings', user: admin, billing: true },
  {
    name: 'live chat in Chrome with mac agents and pasted text',
    user: admin,
    settings: fullSettings,
    billing: true,
    session: {
      conversationId: 'conv_1',
      meetingId: 'meeting_1',
      posthogProjectId: '42',
      userMessage: 'what changed?',
      pastedTexts: [{ index: 0, label: 'notes.txt', text: 'hello' }],
      macAgents,
      letterSurfaces: true,
      artifacts: { conversationId: 'conv_1', emit: jest.fn() },
      clientTools: {
        browser: { version: 1, paneOpen: true, activeTab: null, target: 'chrome' },
        conversationId: 'conv_1',
        emit: jest.fn(),
        longRunning: false,
      },
    },
  },
  {
    name: 'desktop app browser, long running',
    user: member,
    settings: bareSettings,
    billing: false,
    session: {
      conversationId: 'conv_2',
      clientTools: {
        browser: { version: 1, paneOpen: true, activeTab: null, target: 'app' },
        conversationId: 'conv_2',
        emit: jest.fn(),
        longRunning: true,
      },
    },
  },
  {
    name: 'background job',
    user: admin,
    settings: fullSettings,
    billing: true,
    session: {
      conversationId: 'conv_3',
      backgroundJobId: 'job_1',
      unattended: true,
      notifyUser: true,
      macAgents,
      macControl,
    },
  },
  {
    name: 'live chat with Mac control and no coding agent',
    user: member,
    settings: bareSettings,
    billing: false,
    session: { conversationId: 'conv_4', macControl },
  },
];

const routingMessages = [
  "What's on my calendar tomorrow?",
  'Show me the latest Vercel deployments for the web project',
  'How much did we spend on Vercel last month?',
  'Create a Linear issue to fix the login redirect',
  'prep me for my 3pm with Globex',
  'Catch me up on what is going on at the company',
  'Send a Slack message to #eng saying the deploy is done',
  'Make me a PDF one-pager about our Q3 roadmap',
];

const ENV_KEYS = [
  'CHAT_ROUTING_MODE',
  'VERCEL_BILLING_CHAT_ENABLED',
  'PRODUCT_INSIGHTS_CHAT_ENABLED',
  'AI_DISAMBIGUATION_ENABLED',
  'TZ',
] as const;

describe('ChatService model-facing surface', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.TZ = 'UTC';
    process.env.PRODUCT_INSIGHTS_CHAT_ENABLED = 'true';
    delete process.env.AI_DISAMBIGUATION_ENABLED;
    jest.useFakeTimers({
      now: NOW,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  });

  afterAll(() => {
    jest.useRealTimers();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  beforeEach(() => {
    delete process.env.CHAT_ROUTING_MODE;
    process.env.VERCEL_BILLING_CHAT_ENABLED = 'true';
  });

  describe('buildTools', () => {
    it.each(sessionFixtures)('$name', ({ user, session, settings, billing }) => {
      process.env.VERCEL_BILLING_CHAT_ENABLED = billing ? 'true' : 'false';
      const service = makeService();
      const tools = service.buildTools(user, undefined, session, settings);
      expect(describeTools(tools)).toMatchSnapshot();
    });
  });

  it('offers website work to background jobs only when the cloud browser is set up', () => {
    const service = makeService();
    const withBrowser = service.buildTools(admin, undefined, undefined, fullSettings);
    expect(withBrowser.startBackgroundJob.description).toContain('jobs get a cloud browser');

    (service.cloudBrowser as { isAvailable: jest.Mock }).isAvailable.mockReturnValue(false);
    const without = service.buildTools(admin, undefined, undefined, fullSettings);
    expect(without.startBackgroundJob.description).not.toMatch(/cloud browser|website/);
    expect(without.startBackgroundJob.description).toContain('when it\'s done". The job runs');
  });

  describe('Mac control', () => {
    const macToolNames = (tools: Tools) =>
      Object.keys(tools).filter((name) => name.startsWith('mac_'));

    it('offers the mac_* tools only when the desktop reports Mac control, in live chats', () => {
      const service = makeService();
      expect(
        macToolNames(service.buildTools(admin, undefined, { macAgents }, fullSettings)),
      ).toEqual([]);
      expect(
        macToolNames(service.buildTools(admin, undefined, { macControl }, fullSettings)),
      ).toHaveLength(16);
      expect(
        macToolNames(
          service.buildTools(
            admin,
            undefined,
            { macControl, backgroundJobId: 'job_1' },
            fullSettings,
          ),
        ),
      ).toEqual([]);
      // Warm-started on every route, so "what's on my screen" needs no tool search.
      const tools = service.buildTools(admin, undefined, { macControl }, fullSettings);
      const dynamic = service.buildDynamicToolingContext(tools, ['searchMeetings'], {
        restrictToWarmStart: false,
        coreRoute: false,
      });
      expect(dynamic.activeTools).toEqual(expect.arrayContaining(['mac_read', 'mac_paste']));
    });

    it('sends a held Mac action to the chat as a card with what it does, and no model notes', () => {
      const service = makeService();
      const card = service.buildUiToolResult('mac_paste', {
        type: 'mac_action',
        ok: false,
        pendingId: 'pend_1',
        requiresConfirmation: true,
        tool: 'mac_paste',
        title: 'Paste into Messages and send',
        untrustedPreview: 'lunch at 1?',
        previewNote: 'untrustedPreview is the text…',
        question: 'Paste into Messages and send: "lunch at 1?"?',
        message: '"Paste into Messages and send" needs the user\'s OK. It has NOT happened.',
      });
      expect(card).toEqual({
        type: 'mac_action',
        requiresConfirmation: true,
        pendingId: 'pend_1',
        tool: 'mac_paste',
        title: 'Paste into Messages and send',
        preview: 'lunch at 1?',
        previewUntrusted: true,
        question: 'Paste into Messages and send: "lunch at 1?"?',
        openByDefault: true,
      });
    });

    it("marks the model's confirmAction as the model's, so it can never approve a Mac action", async () => {
      const service = makeService();
      const executeConfirmAction = jest.fn().mockResolvedValue({ success: false });
      Object.assign(service, { executeConfirmAction });
      // A later turn: nothing about this turn's tool calls is needed to refuse.
      const tools = service.buildTools(admin, undefined, { macControl }, fullSettings);
      await tools.confirmAction.execute({ pendingId: '  pend_1 ', confirmed: true });
      expect(executeConfirmAction).toHaveBeenCalledWith(
        admin,
        expect.objectContaining({ pendingId: 'pend_1', confirmed: true, source: 'model' }),
      );
    });
  });

  describe('system prompts', () => {
    const run = async (mode: 'intent' | 'core', message: string) => {
      process.env.CHAT_ROUTING_MODE = mode;
      const service = makeService();
      const allTools = service.buildTools(
        admin,
        undefined,
        { conversationId: 'conv_p' },
        fullSettings,
      );
      const plan = await service.planToolsForMessage(message, {}, allTools, [], undefined, {
        coreRoutingAllowed: true,
      });
      const restrictToWarmStart = service.shouldRestrictToWarmStart(message, plan.routeReason);
      const registered = restrictToWarmStart
        ? service.pickToolsByNames(plan.selectedTools, allTools)
        : allTools;
      const coreRoute = isCoreRoute(plan.routeReason);
      const dynamic = service.buildDynamicToolingContext(registered, plan.selectedTools, {
        restrictToWarmStart,
        coreRoute,
      });
      const environmentSection = coreRoute
        ? buildChatEnvironmentSection({
            toolNames: Object.keys(allTools),
            spoken: false,
            unattended: false,
            browser: null,
            mac: null,
            vercelConnected: true,
            posthogConnected: true,
            posthogProjectName: 'Web',
            notionConnected: true,
            bookingProviders: ['calendly'],
          })
        : null;
      const evidence = '## Evidence\n- fixture evidence line';
      // Same call as streamChat on a written (not spoken) turn.
      const promptOptions = { spoken: false };
      const systemPrompt = environmentSection
        ? service.buildCoreSystemPrompt(
            admin,
            dynamic.warmStartTools,
            environmentSection,
            evidence,
            promptOptions,
          )
        : service.buildSystemPrompt(admin, dynamic.warmStartTools, evidence, promptOptions);
      const classifierCalls = (service.aiService as { generateChatText: jest.Mock })
        .generateChatText.mock.calls;
      return {
        plan: {
          intent: plan.intent,
          primaryIntent: plan.primaryIntent,
          routeReason: plan.routeReason,
          candidateIntents: plan.candidateIntents,
          maxSteps: plan.maxSteps,
          retryMode: plan.retryMode,
          eligibleToolNames: plan.eligibleToolNames,
          selectedTools: plan.selectedTools,
          detail: plan.detail,
        },
        restrictToWarmStart,
        resolvedMaxSteps: service.resolveMaxStepsForMessage(
          message,
          plan.intent as ChatIntent,
          plan.maxSteps,
          dynamic.warmStartTools,
        ),
        registeredTools: Object.keys(dynamic.tools),
        activeTools: dynamic.activeTools,
        warmStartTools: Object.keys(dynamic.warmStartTools),
        metaTools: describeTools(
          Object.fromEntries(
            Object.entries(dynamic.tools).filter(([name]) =>
              ['search_tools', 'load_tools'].includes(name),
            ),
          ),
        ),
        capabilityIndex: dynamic.capabilityIndex,
        classifierCalls,
        systemPrompt,
      };
    };

    for (const mode of ['intent', 'core'] as const) {
      it.each(routingMessages)(`${mode}: %s`, async (message) => {
        expect(await run(mode, message)).toMatchSnapshot();
      });
    }

    it.each(['intent', 'core'] as const)('%s: in the user time zone', async (mode) => {
      const result = await withRequestTimeZone('America/Los_Angeles', () =>
        run(mode, 'What is on my calendar today?'),
      );
      expect(result.systemPrompt).toMatchSnapshot();
    });

    it('builds the plain prompt for a user without names', () => {
      const service = makeService();
      const tools = service.buildTools(member, undefined, undefined, bareSettings);
      expect(service.buildSystemPrompt(member, tools, null)).toMatchSnapshot();
    });
  });

  describe('capability index', () => {
    // Slack has no tools, so it is never a capability domain.
    const domains = (Object.keys(TOOL_GROUPS) as ChatIntent[]).filter(
      (domain) => TOOL_GROUPS[domain].length > 0,
    );
    it.each([false, true])('coreRoute=%s', (coreRoute) => {
      const service = makeService();
      expect(service.buildCapabilityIndex(domains, coreRoute)).toMatchSnapshot();
      expect(
        service.buildCapabilityIndex(['vercel', 'general'], coreRoute),
      ).toMatchSnapshot();
    });
  });

  describe('prompt add-ons', () => {
    it('appends summary, scope, open routine, channel style and retry note', () => {
      const service = makeService();
      expect({
        summary: service.appendConversationSummaryToSystemPrompt('BASE', {
          topics: ['launch'],
          decisions: ['ship Friday'],
          actionItems: ['Ada writes the notes'],
          entities: {
            tasks: [{ key: 'ENG-1', title: 'Fix login', status: 'open' }],
            meetings: [{ id: 'meeting_1', title: 'Weekly sync', date: '2026-11-10' }],
            people: [{ name: 'Mo', role: 'engineer' }],
            projects: [{ name: 'web', id: 'prj_1' }],
          },
          turnCount: 12,
        }),
        noSummary: service.appendConversationSummaryToSystemPrompt('BASE', null),
        scope: service.appendScopeContextToSystemPrompt('BASE', {
          meeting: { meetingId: 'meeting_1', title: 'Weekly sync' },
          vercel: { projectId: 'prj_1', projectName: 'web' },
        }),
        emptyScope: service.appendScopeContextToSystemPrompt('BASE', {}),
        openSchedule: service.appendOpenScheduleToSystemPrompt('BASE', ' sched_1 '),
        noSchedule: service.appendOpenScheduleToSystemPrompt('BASE', '  '),
        imessage: service.buildAgentChannelPromptAddendum('imessage', {
          tone: 'concise',
          prepAnswer: { meetingTitle: 'Board "prep"' },
        }),
        imessageDefault: service.buildAgentChannelPromptAddendum('imessage'),
        slack: service.buildAgentChannelPromptAddendum('slack'),
        retry: service.buildRetrySystemNote('listVercelProjects'),
      }).toMatchSnapshot();
    });
  });

  describe('progress labels', () => {
    it('labels every tool', () => {
      const service = makeService();
      const tools = service.buildTools(admin, undefined, sessionFixtures[1].session, fullSettings);
      const names = [
        ...Object.keys(tools),
        ...Object.values(TOOL_GROUPS).flat(),
        'search_tools',
        'load_tools',
        'unknownTool',
      ];
      const labels = Object.fromEntries(
        [...new Set(names)].map((name) => [name, service.getToolProgressLabel(name)]),
      );
      const withArgs = {
        browserOpen: service.getToolProgressLabel('browserOpen', {
          url: 'https://www.notion.so/x',
        }),
        searchWeb: service.getToolProgressLabel('searchWeb', { query: 'nest js' }),
        delegateToAgent: service.getToolProgressLabel('delegateToAgent', { agent: 'claude' }),
        mac_paste: service.getToolProgressLabel('mac_paste', { app: 'Conductor' }),
        mac_read: service.getToolProgressLabel('mac_read', { app: 'Claude' }),
        getCalendarEventsForDate: service.getToolProgressLabel('getCalendarEventsForDate', {
          date: 'tomorrow',
        }),
      };
      expect({ labels, withArgs }).toMatchSnapshot();
    });
  });

  describe('follow-up prompt', () => {
    it.each([false, true])('plainWords=%s', async (plainWords) => {
      const generate = generateText as unknown as jest.Mock;
      generate.mockReset();
      generate.mockResolvedValue({ output: { suggestions: ['Show me more', 'Draft the email'] } });
      const service = makeService();
      const suggestions = await service.tryGenerateFollowUpSuggestions(
        'Here are the three deployments from today. The last one failed on a type error in the checkout page, and the two before it went out fine.',
        'what shipped today?',
        admin,
        'conv_f',
        undefined,
        plainWords,
      );
      const [request] = generate.mock.calls[0] as [Record<string, unknown>];
      expect({
        suggestions,
        languageModel: (service.aiService as { getLanguageModel: jest.Mock }).getLanguageModel.mock
          .calls,
        messages: request.messages,
        providerOptions: request.providerOptions,
        model: request.model,
      }).toMatchSnapshot();
    });
  });
});
