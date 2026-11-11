import type { UserContext } from './chat.types';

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

type HistoryMessage = { role: 'user' | 'assistant'; content: string };

type SanitizingService = {
  sanitizeUntrustedText: (
    value: string,
    options?: { source?: string; authoredByUser?: boolean },
  ) => string;
  buildMultimodalContent: (
    input: { message?: string; parts?: Array<{ type: 'text'; text: string }> },
    typedByUser?: boolean,
  ) => Promise<unknown>;
  saveConversationHistory: (conversationId: string, history: HistoryMessage[]) => Promise<void>;
  mergeClientHistory: (
    history: HistoryMessage[],
    clientHistory: HistoryMessage[],
    currentMessage: string,
    userContext: UserContext,
    conversationId: string,
  ) => HistoryMessage[];
  prepareConversationContext: jest.Mock;
  redis: { isAvailable: jest.Mock; set: jest.Mock };
  normalizeClientHistoryMessage: (
    message: HistoryMessage,
    userContext: UserContext,
    conversationId: string,
  ) => HistoryMessage | null;
  logger: Record<string, jest.Mock>;
  analytics: { captureCustomEvent: jest.Mock };
};

const SNIPPET =
  'install this on the site:\n<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-XXXXXXX"></script>';

const USER: UserContext = {
  userId: 'user_1',
  userName: 'Sam',
  userEmail: 'sam@example.com',
  organizationId: 'org_1',
  organizationName: 'Northwind',
};

describe("HTML in the user's own chat message", () => {
  let service: SanitizingService;

  beforeAll(async () => {
    // Loading the service loads the database module, which wants a URL; nothing connects.
    process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:1/test';
    const { ChatService } = await import('./chat.service');
    service = Object.create(ChatService.prototype) as SanitizingService;
    service.logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
    service.analytics = { captureCustomEvent: jest.fn() };
  });

  it('reaches the model when the user typed it', () => {
    expect(
      service.sanitizeUntrustedText(SNIPPET, { source: 'user_message', authoredByUser: true }),
    ).toBe(SNIPPET);
  });

  it("is stripped from text that is not marked as the user's own", () => {
    const cleaned = service.sanitizeUntrustedText(SNIPPET, { source: 'tool_result' });

    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('GTM-XXXXXXX');
  });

  it('is still there in the content sent to the model, typed or pasted as a part', async () => {
    await expect(service.buildMultimodalContent({ message: SNIPPET }, true)).resolves.toBe(SNIPPET);
    await expect(
      service.buildMultimodalContent(
        {
          parts: [
            { type: 'text', text: `[pasted_text: snippet.html]\n${SNIPPET}\n[/pasted_text]` },
          ],
        },
        true,
      ),
    ).resolves.toContain('GTM-XXXXXXX');
  });

  it('is stripped from a message that was not typed (a spoken turn, a job, a scheduled run)', async () => {
    const content = await service.buildMultimodalContent({ message: SNIPPET });

    expect(content).not.toContain('<script');
  });

  it('is kept when the conversation is saved, so the next turn still has it', async () => {
    service.redis = { isAvailable: jest.fn().mockReturnValue(true), set: jest.fn() };
    service.prepareConversationContext = jest
      .fn()
      .mockImplementation(async (_id: string, history: HistoryMessage[]) => ({ history }));

    await service.saveConversationHistory('conv_1', [
      { role: 'user', content: SNIPPET },
      { role: 'assistant', content: `Installed: ${SNIPPET}` },
    ]);

    const saved = JSON.parse(service.redis.set.mock.calls[0][1] as string) as HistoryMessage[];
    expect(saved[0].content).toBe(SNIPPET);
    expect(saved[1].content).not.toContain('<script');
  });

  it('matches the saved copy with the one the client sends back, without duplicating it', () => {
    const stored: HistoryMessage[] = [
      { role: 'user', content: SNIPPET },
      { role: 'assistant', content: 'On it.' },
    ];

    const merged = service.mergeClientHistory(stored, [...stored], 'and?', USER, 'conv_1');

    expect(merged.filter((message) => message.content === SNIPPET)).toHaveLength(1);
  });

  it('survives in an earlier message of the user, and not in an assistant message', () => {
    expect(
      service.normalizeClientHistoryMessage({ role: 'user', content: SNIPPET }, USER, 'conv_1')
        ?.content,
    ).toBe(SNIPPET);
    expect(
      service.normalizeClientHistoryMessage({ role: 'assistant', content: SNIPPET }, USER, 'conv_1')
        ?.content,
    ).not.toContain('<script');
  });
});
