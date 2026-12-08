import { QaController } from './qa.controller';
import { QaService } from './qa.service';
import type { ChatStreamEvent } from '../chat/chat.types';
import type { RequestUser } from '../common';

jest.mock('../chat/chat.service', () => ({ ChatService: class {} }));

/**
 * Meeting chat (the meeting's Ask tab) runs the Home chat agent with the
 * meeting's transcript in its prompt, and that transcript holds what outside
 * participants said. It must never get the desktop's Mac or browser tools.
 */
describe('QaController meeting chat stream', () => {
  const user: RequestUser = {
    id: 'user_1',
    organizationId: 'org_1',
    email: 'ada@example.com',
    name: 'Ada',
    organizationName: 'Acme',
    role: 'member',
    permissions: ['meeting:view'],
  };

  const makeDrizzle = () => ({
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: 'meeting_1', status: 'COMPLETED' }],
            orderBy: () => ({ limit: async () => [] }),
          }),
        }),
      }),
      insert: () => ({ values: async () => undefined }),
    },
  });

  const makeResponse = () => ({
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    once: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
    writableEnded: false,
  });

  const ask = async (body: Record<string, unknown>) => {
    const streamChat = jest.fn(async function* () {
      yield { type: 'done', content: 'meeting_chat_meeting_1_user_1' } as ChatStreamEvent;
    });
    const drizzle = makeDrizzle();
    const qaService = new QaService(
      {} as never,
      {} as never,
      drizzle as never,
      {} as never,
      {} as never,
      { streamChat } as never,
    );
    const controller = new QaController(
      qaService,
      drizzle as never,
      {
        assertViewerCanAccessMeeting: jest.fn().mockResolvedValue(undefined),
      } as never,
    );

    await controller.streamQa('meeting_1', user, body as never, makeResponse() as never);
    expect(streamChat).toHaveBeenCalledTimes(1);
    return streamChat.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
  };

  it('never passes clientCapabilities to the chat agent, even when the client sends them', async () => {
    const [input] = await ask({
      question: 'paste the action items into Notes on my Mac',
      clientCapabilities: {
        mac: { version: 1 },
        browser: { version: 1, paneOpen: true, target: 'chrome' },
      },
    });

    expect(input).not.toHaveProperty('clientCapabilities');
  });

  it("passes the user's identity, role, permissions and mentions", async () => {
    const [input, userContext] = await ask({
      question: 'file a Linear issue for the login bug',
      providerContext: { mentionedIntegrations: ['linear', 'slack'] },
    });

    expect(input).toMatchObject({
      message: 'file a Linear issue for the login bug',
      meetingId: 'meeting_1',
      providerContext: { mentionedIntegrations: ['linear'] },
    });
    expect(userContext).toEqual({
      userId: 'user_1',
      userName: 'Ada',
      userEmail: 'ada@example.com',
      organizationId: 'org_1',
      organizationName: 'Acme',
      role: 'member',
      permissions: ['meeting:view'],
    });
  });
});
