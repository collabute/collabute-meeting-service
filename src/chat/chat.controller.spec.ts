import type { RequestUser } from '../common';
import type { ChatController as ChatControllerType } from './chat.controller';

jest.mock('./chat.service', () => ({
  ChatService: class {},
}));

jest.mock('./evals/eval-failure.service', () => ({
  EvalFailureService: class {},
}));

const { ChatController } = require('./chat.controller') as {
  ChatController: typeof ChatControllerType;
};

describe('ChatController home chat history', () => {
  const user: RequestUser = {
    id: 'user-1',
    organizationId: 'org-1',
    email: 'member@example.com',
    role: 'member',
    permissions: [],
  };

  let chatService: {
    listHomeChatSessions: jest.Mock;
    loadHomeChatSessionForResume: jest.Mock;
    syncHomeChatSession: jest.Mock;
  };
  let controller: ChatControllerType;

  beforeEach(() => {
    chatService = {
      listHomeChatSessions: jest.fn().mockResolvedValue([
        {
          id: 'conv_1',
          title: 'Latest chat',
          preview: 'Preview',
          updatedAt: '2026-05-29T12:00:00.000Z',
        },
      ]),
      loadHomeChatSessionForResume: jest.fn().mockResolvedValue({
        sessionId: 'conv_1',
        messages: [
          {
            id: 'msg-1',
            role: 'user',
            content: 'Hello',
            createdAt: '2026-05-29T12:00:00.000Z',
          },
        ],
      }),
      syncHomeChatSession: jest.fn().mockResolvedValue(undefined),
    };

    controller = new ChatController(chatService as never, {} as never);
  });

  it('lists recent home chat sessions for the current user', async () => {
    const result = await controller.listHomeChatSessions(user);

    expect(chatService.listHomeChatSessions).toHaveBeenCalledWith('user-1');
    expect(result.sessions).toHaveLength(1);
  });

  it('loads home chat session messages and resumes server-side history', async () => {
    const result = await controller.getHomeChatSessionMessages(user, 'conv_1');

    expect(chatService.loadHomeChatSessionForResume).toHaveBeenCalledWith('conv_1', 'user-1');
    expect(result.sessionId).toBe('conv_1');
    expect(result.messages).toHaveLength(1);
  });

  it('syncs a finished home chat session for the current user', async () => {
    const result = await controller.syncHomeChatSession(user, 'conv_1', {
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      [{ role: 'user', content: 'Hello' }],
    );
    expect(result).toEqual({ ok: true });
  });
});
