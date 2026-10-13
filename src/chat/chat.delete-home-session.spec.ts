jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ChatService } from './chat.service';

interface DeleteHarness {
  homeChatHistory: {
    sessionExists: jest.Mock;
    deleteSession: jest.Mock;
    syncSession: jest.Mock;
  };
  gatewayMemory: { forgetConversation: jest.Mock };
  redis: {
    isAvailable: jest.Mock;
    set: jest.Mock;
    exists: jest.Mock;
    lrange: jest.Mock;
    del: jest.Mock;
  };
  logger: { warn: jest.Mock };
  deleteHomeChatSession: (sessionId: string, userId: string, organizationId: string) => Promise<void>;
  syncHomeChatSession: ChatService['syncHomeChatSession'];
}

function createHarness(options: { exists?: boolean; forgotten?: boolean } = {}): DeleteHarness {
  const harness = Object.create(ChatService.prototype) as DeleteHarness;
  harness.logger = { warn: jest.fn() };
  harness.homeChatHistory = {
    sessionExists: jest.fn().mockResolvedValue(options.exists ?? true),
    deleteSession: jest.fn().mockResolvedValue(true),
    syncSession: jest.fn().mockResolvedValue(undefined),
  };
  harness.gatewayMemory = {
    forgetConversation: jest.fn().mockResolvedValue(options.forgotten ?? true),
  };
  harness.redis = {
    isAvailable: jest.fn(() => true),
    set: jest.fn().mockResolvedValue(undefined),
    exists: jest.fn().mockResolvedValue(false),
    lrange: jest.fn().mockResolvedValue(['"run_1"']),
    del: jest.fn().mockResolvedValue(undefined),
  };
  return harness;
}

describe('ChatService.deleteHomeChatSession', () => {
  it('forgets memory, deletes the chat, and clears its cached state', async () => {
    const harness = createHarness();

    await harness.deleteHomeChatSession('conv_1', 'user-1', 'org-1');

    expect(harness.gatewayMemory.forgetConversation).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'conv_1',
    });
    expect(harness.homeChatHistory.deleteSession).toHaveBeenCalledWith('conv_1', 'user-1', 'org-1');
    expect(harness.redis.set).toHaveBeenCalledWith('chat:deleted:conv_1', '1', expect.any(Number));
    const deletedKeys = harness.redis.del.mock.calls.map(([key]) => key);
    expect(deletedKeys).toEqual(
      expect.arrayContaining([
        'chat:history:conv_1',
        'chat:summary:conv_1',
        'chat:scope:conv_1',
        'run:conversation:conv_1',
        'run:run_1',
      ]),
    );
  });

  it("returns 404 for a chat the user doesn't own and touches nothing", async () => {
    const harness = createHarness({ exists: false });

    await expect(harness.deleteHomeChatSession('conv_1', 'user-1', 'org-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(harness.gatewayMemory.forgetConversation).not.toHaveBeenCalled();
    expect(harness.homeChatHistory.deleteSession).not.toHaveBeenCalled();
  });

  it('keeps the chat when memory could not be cleared', async () => {
    const harness = createHarness({ forgotten: false });

    await expect(harness.deleteHomeChatSession('conv_1', 'user-1', 'org-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(harness.homeChatHistory.deleteSession).not.toHaveBeenCalled();
  });

  it('ignores a late sync for a deleted chat', async () => {
    const harness = createHarness();
    harness.redis.exists.mockResolvedValue(true);

    await harness.syncHomeChatSession('conv_1', 'user-1', 'org-1', [
      { role: 'user', content: 'Hello' },
    ]);

    expect(harness.homeChatHistory.syncSession).not.toHaveBeenCalled();
  });
});
