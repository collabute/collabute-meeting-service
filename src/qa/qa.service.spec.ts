import { QaService } from './qa.service';
import type { ChatStreamEvent } from '../chat/chat.types';

jest.mock('../chat/chat.service', () => ({ ChatService: class {} }));

describe('QaService.streamAnswer', () => {
  const insertedValues: unknown[] = [];
  const storedHistory = [
    { role: 'assistant', content: 'Here is the onboarding doc…' },
    { role: 'user', content: 'Write the onboarding doc we discussed' },
  ];

  const makeDrizzle = () => ({
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: async () => [...storedHistory] }),
          }),
        }),
      }),
      insert: () => ({
        values: async (value: unknown) => {
          insertedValues.push(value);
        },
      }),
    },
  });

  const run = async (events: ChatStreamEvent[]) => {
    insertedValues.length = 0;
    const streamChat = jest.fn(async function* () {
      yield* events;
    });
    const service = new QaService(
      {} as never,
      {} as never,
      makeDrizzle() as never,
      {} as never,
      {} as never,
      { streamChat } as never,
    );
    const out: ChatStreamEvent[] = [];
    for await (const event of service.streamAnswer(
      'meeting_1',
      'user_1',
      { question: 'give me the whole thing as a PDF' },
      'org_1',
      'a@b.co',
    )) {
      out.push(event);
    }
    return { out, streamChat };
  };

  it('runs the Home chat agent scoped to the meeting', async () => {
    const { streamChat } = await run([{ type: 'done', content: 'conv' }]);

    expect(streamChat).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'give me the whole thing as a PDF',
        meetingId: 'meeting_1',
        conversationId: 'meeting_chat_meeting_1_user_1',
        history: [
          { role: 'user', content: 'Write the onboarding doc we discussed' },
          { role: 'assistant', content: 'Here is the onboarding doc…' },
        ],
      }),
      expect.objectContaining({ userId: 'user_1', organizationId: 'org_1' }),
      undefined,
      undefined,
    );
  });

  it('forwards file progress and keeps the turn in the meeting history', async () => {
    const artifact = { toolCallId: 'call_1', status: 'generating' } as never;
    const { out } = await run([
      { type: 'conversation_id', conversationId: 'meeting_chat_meeting_1_user_1' },
      { type: 'tool_call', toolCall: { id: 'call_1', name: 'createArtifact', arguments: {} } },
      { type: 'artifact', artifact },
      { type: 'chunk', content: 'Your PDF is ready.' },
      { type: 'done', content: 'meeting_chat_meeting_1_user_1' },
    ]);

    expect(out.map((event) => event.type)).toEqual(['tool_call', 'artifact', 'chunk', 'done']);
    expect(out[1]).toEqual({ type: 'artifact', artifact });
    expect(insertedValues).toEqual([
      expect.objectContaining({ role: 'user', content: 'give me the whole thing as a PDF' }),
      expect.objectContaining({ role: 'assistant', content: 'Your PDF is ready.' }),
    ]);
  });

  it('forwards user identity, RBAC permissions, documents, and client capabilities to ChatService', async () => {
    insertedValues.length = 0;
    const streamChat = jest.fn(async function* () {
      yield { type: 'done', content: 'meeting_chat_meeting_1_user_1' } as ChatStreamEvent;
    });
    const service = new QaService(
      {} as never,
      {} as never,
      makeDrizzle() as never,
      {} as never,
      {} as never,
      { streamChat } as never,
    );

    for await (const _event of service.streamAnswer(
      'meeting_1',
      'user_1',
      {
        question: 'create a Linear task from this meeting',
        providerContext: {
          mentionedIntegrations: ['linear'],
          posthog: { projectId: 'ph_1' },
        },
        documents: [
          {
            id: 'doc_1',
            name: 'spec.pdf',
            label: 'spec.pdf',
            index: 0,
            content: 'Spec details',
            citationUrl: 'https://app.example.com/docs/doc_1',
            origin: 'attached',
          },
        ],
        clientCapabilities: { browser: { version: 1, paneOpen: true, target: 'chrome' } },
      },
      'org_1',
      'a@b.co',
      undefined,
      {
        userName: 'Alice',
        organizationName: 'Acme',
        role: 'ADMIN',
        permissions: ['task:create', 'org:view'],
      },
    )) {
      // drain
    }

    expect(streamChat).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'create a Linear task from this meeting',
        meetingId: 'meeting_1',
        providerContext: {
          mentionedIntegrations: ['linear'],
          posthog: { projectId: 'ph_1' },
        },
        documents: [expect.objectContaining({ id: 'doc_1', name: 'spec.pdf' })],
        clientCapabilities: { browser: { version: 1, paneOpen: true, target: 'chrome' } },
      }),
      expect.objectContaining({
        userId: 'user_1',
        userName: 'Alice',
        userEmail: 'a@b.co',
        organizationId: 'org_1',
        organizationName: 'Acme',
        role: 'ADMIN',
        permissions: ['task:create', 'org:view'],
      }),
      undefined,
      undefined,
    );
  });
});
