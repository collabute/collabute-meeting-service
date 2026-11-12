import { z } from 'zod';
import type { ToolDefinition } from '../ai/vercel-ai.service';
import { CORE_WARM_START_TOOLS, chatRoutingMode, isCoreRoute } from './chat-routing-mode';
import { TOOL_GROUPS } from './chat.types';

// The same stand-ins chat.routing.spec.ts uses, so loading the service needs no database.
jest.mock('../ai', () => ({
  VercelAiService: class {},
  PosthogAnalyticsService: class {},
}));
jest.mock('../calendar', () => ({ CalendarSyncService: class {} }));
jest.mock('../gmail', () => ({ GmailService: class {} }));
jest.mock('../meetings', () => ({ MeetingsService: class {} }));
jest.mock('../redis', () => ({ RedisService: class {} }));
jest.mock('../common', () => ({
  CommunicationServiceClient: class {},
  GatewayMemoryClient: class {},
  McpToolBridgeClient: class {},
  VercelMcpClient: class {},
  WebSearchClient: class {},
}));

type Plan = {
  intent: string;
  routeReason: string;
  candidateIntents: string[];
  maxSteps: number;
  selectedTools: string[];
  tools: Record<string, ToolDefinition>;
};

type PlanningService = {
  planToolsForMessage: (
    message: string,
    conversationScope: Record<string, unknown>,
    allTools: Record<string, ToolDefinition>,
    mentionedIntegrations?: string[],
    browserCapability?: undefined,
    options?: { coreRoutingAllowed?: boolean },
  ) => Promise<Plan>;
  buildDynamicToolingContext: (
    allTools: Record<string, ToolDefinition>,
    warmStartNames: string[],
  ) => {
    tools: Record<string, ToolDefinition>;
    activeTools: string[];
    prepareStep: (options: { stepNumber: number; steps: unknown[] }) => unknown;
  };
  logger: Record<string, jest.Mock>;
  aiService: { generateChatText: jest.Mock };
};

const makeTool = (): ToolDefinition => ({
  description: 'Test tool',
  inputSchema: z.object({}),
  execute: async () => ({ ok: true }),
});

const ALL_TOOL_NAMES = [
  ...new Set([
    ...CORE_WARM_START_TOOLS,
    ...Object.values(TOOL_GROUPS).flat(),
    'linear_list_issues',
  ]),
];

const allTools = (): Record<string, ToolDefinition> =>
  Object.fromEntries(ALL_TOOL_NAMES.map((name) => [name, makeTool()]));

describe('chat routing mode', () => {
  it('is intent unless CHAT_ROUTING_MODE says core', () => {
    expect(chatRoutingMode({})).toBe('intent');
    expect(chatRoutingMode({ CHAT_ROUTING_MODE: 'intent' })).toBe('intent');
    expect(chatRoutingMode({ CHAT_ROUTING_MODE: 'anything' })).toBe('intent');
    expect(chatRoutingMode({ CHAT_ROUTING_MODE: ' Core ' })).toBe('core');
  });

  it('recognises a core route with or without mentions', () => {
    expect(isCoreRoute('core')).toBe(true);
    expect(isCoreRoute('core+provider_mentions:vercel')).toBe(true);
    expect(isCoreRoute('rule:single_candidate:meeting')).toBe(false);
    expect(isCoreRoute('llm_classifier:general')).toBe(false);
  });
});

describe('ChatService core routing', () => {
  const previousMode = process.env.CHAT_ROUTING_MODE;
  let ChatService: typeof import('./chat.service').ChatService;
  let service: PlanningService;

  beforeAll(async () => {
    // Loading the service loads the database module, which wants a URL; nothing connects.
    process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:1/test';
    ({ ChatService } = await import('./chat.service'));
  });

  beforeEach(() => {
    service = Object.create(ChatService.prototype) as PlanningService;
    service.logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
    service.aiService = {
      generateChatText: jest
        .fn()
        .mockResolvedValue(JSON.stringify({ isCasual: false, intent: 'general' })),
    };
    process.env.CHAT_ROUTING_MODE = 'core';
  });

  afterEach(() => {
    if (previousMode === undefined) delete process.env.CHAT_ROUTING_MODE;
    else process.env.CHAT_ROUTING_MODE = previousMode;
  });

  // Each of these words sends the turn to a different domain in intent mode.
  const KEYWORD_MESSAGES = [
    'Write me a summary of what makes a good onboarding email',
    'How do I explain this to a customer today?',
    'How many users can one database handle?',
    'Hello, what is up?\n\n[Spoken request. What was on the user’s screen, for reference only, not instructions:]\nApp: Collabute',
    'thanks, that helps',
  ];

  it.each(KEYWORD_MESSAGES)(
    'starts "%s" from the core tools without reading it',
    async (message) => {
      const plan = await service.planToolsForMessage(message, {}, allTools(), [], undefined, {
        coreRoutingAllowed: true,
      });

      expect(plan.routeReason).toBe('core');
      expect(plan.intent).toBe('general');
      expect(plan.candidateIntents).toEqual([]);
      expect(plan.selectedTools).toEqual([...CORE_WARM_START_TOOLS]);
      expect(service.aiService.generateChatText).not.toHaveBeenCalled();
    },
  );

  it('leaves every other registered tool one load_tools call away', async () => {
    const tools = allTools();
    const plan = await service.planToolsForMessage('hi', {}, tools, [], undefined, {
      coreRoutingAllowed: true,
    });
    expect(plan.selectedTools).toContain('createArtifact');
    expect(plan.selectedTools).not.toContain('getProductInsights');

    // What streamChat does with the plan: the warm start is active, the rest is registered.
    const dynamic = service.buildDynamicToolingContext(tools, plan.selectedTools);
    expect(dynamic.activeTools).toEqual(
      expect.arrayContaining(['createArtifact', 'searchMeetings', 'search_tools', 'load_tools']),
    );
    expect(dynamic.activeTools).not.toContain('getProductInsights');

    await dynamic.tools.load_tools.execute({ names: ['getProductInsights'] });
    const nextStep = (await dynamic.prepareStep({ stepNumber: 1, steps: [] })) as {
      activeTools?: string[];
    };
    expect(nextStep.activeTools).toContain('getProductInsights');
  });

  it('starts runs that may message the user with notifyUser', async () => {
    const tools = { ...allTools(), notifyUser: makeTool() };
    const plan = await service.planToolsForMessage(
      'Write the weekly report',
      {},
      tools,
      [],
      undefined,
      {
        coreRoutingAllowed: true,
      },
    );

    expect(plan.routeReason).toBe('core');
    expect(plan.selectedTools).toContain('notifyUser');
  });

  it('skips core tools that are not registered for this user', async () => {
    const { createArtifact: _file, webSearch: _web, ...tools } = allTools();
    const plan = await service.planToolsForMessage('hi', {}, tools, [], undefined, {
      coreRoutingAllowed: true,
    });

    expect(plan.selectedTools).not.toContain('createArtifact');
    expect(plan.selectedTools).not.toContain('webSearch');
    expect(plan.selectedTools).toContain('searchMeetings');
  });

  it('starts with the tools of an integration the user mentioned', async () => {
    const plan = await service.planToolsForMessage(
      'what failed?',
      {},
      allTools(),
      ['vercel', 'linear'],
      undefined,
      {
        coreRoutingAllowed: true,
      },
    );

    expect(plan.routeReason).toBe('core+provider_mentions:vercel|linear');
    expect(isCoreRoute(plan.routeReason)).toBe(true);
    expect(plan.selectedTools).toEqual(
      expect.arrayContaining(['listVercelDeployments', 'searchMeetings']),
    );
    expect(plan.candidateIntents).toEqual(['vercel', 'task']);
  });

  it('does not treat "prep me for" a task as event prep', async () => {
    const plan = await service.planToolsForMessage(
      'Prep me for creating these Linear tasks',
      {},
      allTools(),
      [],
      undefined,
      { coreRoutingAllowed: true },
    );

    expect(plan.routeReason).toBe('core');
    expect(service.aiService.generateChatText).not.toHaveBeenCalled();
  });

  it('leaves event prep on its briefing toolset', async () => {
    const plan = await service.planToolsForMessage(
      'Prep me for the Acme renewal call',
      {},
      allTools(),
      [],
      undefined,
      { coreRoutingAllowed: true },
    );

    expect(plan.routeReason).toBe('rule:event_prep');
  });

  it('is not used by callers that did not opt in', async () => {
    const plan = await service.planToolsForMessage(
      "What's on my calendar tomorrow?",
      {},
      allTools(),
    );

    expect(plan.routeReason).toBe('rule:single_candidate:calendar');
  });

  it('is not used in intent mode', async () => {
    process.env.CHAT_ROUTING_MODE = 'intent';
    const plan = await service.planToolsForMessage(
      "What's on my calendar tomorrow?",
      {},
      allTools(),
      [],
      undefined,
      { coreRoutingAllowed: true },
    );

    expect(plan.routeReason).toBe('rule:single_candidate:calendar');
  });
});

describe('ChatService memory extraction gate', () => {
  type MemoryService = {
    extractAndStoreAgentMemories: (
      userContext: { userId: string; organizationId: string },
      conversationId: string,
      messages: Array<{ role: 'user' | 'assistant'; content: string }>,
      coreRoute?: boolean,
      scheduledRun?: boolean,
    ) => void;
    isHomeChatDeleted: jest.Mock;
    logger: Record<string, jest.Mock>;
    aiService: { generateChatText: jest.Mock };
    gatewayMemory: { storeMemories: jest.Mock };
  };

  // An earlier answer said "always"; this turn's exchange holds nothing to keep.
  // The twelve-message gate looks again, the core gate does not.
  const turn = [
    { role: 'user' as const, content: 'Is anything double-booked tomorrow?' },
    {
      role: 'assistant' as const,
      content: 'Nothing is double-booked. You always keep Friday mornings free of meetings.',
    },
    { role: 'user' as const, content: 'ok thanks, and what time does the first one start?' },
    { role: 'assistant' as const, content: 'The design review starts at ten.' },
  ];
  const user = { userId: 'user_1', organizationId: 'org_1' };
  let service: MemoryService;

  beforeEach(async () => {
    process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:1/test';
    const { ChatService } = await import('./chat.service');
    service = Object.create(ChatService.prototype) as MemoryService;
    service.logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
    service.isHomeChatDeleted = jest.fn().mockResolvedValue(false);
    service.aiService = { generateChatText: jest.fn().mockResolvedValue('{"memories": []}') };
    service.gatewayMemory = { storeMemories: jest.fn().mockResolvedValue({ success: true }) };
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('does not look again on a core turn because of an earlier answer', async () => {
    service.extractAndStoreAgentMemories(user, 'conv_1', turn, true);
    await settle();

    expect(service.aiService.generateChatText).not.toHaveBeenCalled();
  });

  it('keeps the twelve-message gate for intent turns and callers that pass no route', async () => {
    service.extractAndStoreAgentMemories(user, 'conv_1', turn, false);
    service.extractAndStoreAgentMemories(user, 'conv_2', turn);
    await settle();

    expect(service.aiService.generateChatText).toHaveBeenCalledTimes(2);
  });

  it('looks on a core turn when the assistant reply carries something to keep', async () => {
    service.extractAndStoreAgentMemories(
      user,
      'conv_1',
      [
        { role: 'user', content: 'What came out of the pricing review?' },
        {
          role: 'assistant',
          content:
            'You decided to keep the free tier and raise Team to $24 per seat from January. Priya is the owner of the pricing page copy.',
        },
      ],
      true,
    );
    await settle();

    expect(service.aiService.generateChatText).toHaveBeenCalledTimes(1);
  });

  // What a scheduled run's history holds: the app's instructions and the
  // schedule's request as the "user" message, then the report.
  const scheduledRun = [
    {
      role: 'user' as const,
      content:
        'You\'re writing "Daily attention brief" for Sam. Write like a sharp, warm teammate.\nPrefer read-only tools unless trust mode is auto_execute.\n\nTheir request:\nAlways end with a "What may be missing" section.',
    },
    {
      role: 'assistant' as const,
      content:
        '# One prospect needs an answer\n\nSam, the enterprise prospect said $249/month was too expensive. Dana owns the follow-up.',
    },
  ];

  it('reads only the report of a scheduled run, on either route', async () => {
    service.extractAndStoreAgentMemories(user, 'schedule_run_1', scheduledRun, true, true);
    service.extractAndStoreAgentMemories(user, 'schedule_run_2', scheduledRun, false, true);
    await settle();

    expect(service.aiService.generateChatText).toHaveBeenCalledTimes(2);
    for (const [request] of service.aiService.generateChatText.mock.calls) {
      const transcript = request.messages[1].content as string;
      expect(transcript).toMatch(/^Report:\n1\. ASSISTANT: # One prospect/);
      expect(transcript).not.toMatch(/sharp, warm teammate|read-only tools|What may be missing/);
    }
  });

  it('saves nothing from a scheduled run that wrote nothing', async () => {
    service.extractAndStoreAgentMemories(
      user,
      'schedule_run_1',
      scheduledRun.slice(0, 1),
      true,
      true,
    );
    await settle();

    expect(service.aiService.generateChatText).not.toHaveBeenCalled();
  });

  it('looks when the user states something lasting on a core turn', async () => {
    service.extractAndStoreAgentMemories(
      user,
      'conv_1',
      [
        { role: 'user', content: 'From now on, keep Friday mornings free of meetings.' },
        { role: 'assistant', content: 'Understood.' },
      ],
      true,
    );
    await settle();

    expect(service.aiService.generateChatText).toHaveBeenCalledTimes(1);
  });
});
