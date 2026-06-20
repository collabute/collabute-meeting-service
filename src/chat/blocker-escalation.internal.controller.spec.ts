jest.mock('./chat.service', () => ({
  ChatService: class {},
}));

import { HttpException, HttpStatus } from '@nestjs/common';
import type { BlockerEscalationInternalController as BlockerEscalationInternalControllerType } from './blocker-escalation.internal.controller';

const { BlockerEscalationInternalController } = require('./blocker-escalation.internal.controller') as {
  BlockerEscalationInternalController: typeof BlockerEscalationInternalControllerType;
};

describe('BlockerEscalationInternalController', () => {
  const originalEnv = process.env.INTERNAL_SERVICE_KEY;

  beforeEach(() => {
    process.env.INTERNAL_SERVICE_KEY = 'test-internal-key';
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.INTERNAL_SERVICE_KEY;
    } else {
      process.env.INTERNAL_SERVICE_KEY = originalEnv;
    }
  });

  it('returns meeting context and task preview with pendingId', async () => {
    const chatService = {
      prepareBlockerEscalation: jest.fn().mockResolvedValue({
        meetingContext: {
          id: 'meeting_1',
          title: 'Sprint planning',
          dateLabel: 'Today',
          snippets: ['Vendor API keys are still blocked'],
        },
        taskPreview: {
          type: 'task_preview',
          action: 'create',
          pendingId: 'pending_1',
          task: {
            title: 'Unblock vendor API integration',
            priority: 'HIGH',
          },
          requiresConfirmation: true,
        },
      }),
    };
    const controller = new BlockerEscalationInternalController(chatService as never);

    const result = await controller.prepare('test-internal-key', {
      userId: 'user_1',
      userEmail: 'user@example.com',
      organizationId: 'org_1',
      blockerId: 'blocker_1',
      blockerTitle: 'API dependency blocked',
      projectId: 'proj_1',
      provider: 'jira',
    });

    expect(chatService.prepareBlockerEscalation).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_1',
        organizationId: 'org_1',
      }),
      expect.objectContaining({
        blockerId: 'blocker_1',
        projectId: 'proj_1',
        provider: 'JIRA',
      }),
    );
    expect(result.taskPreview).toEqual(
      expect.objectContaining({
        pendingId: 'pending_1',
      }),
    );
  });

  it('maps linear provider to LINEAR for prepareCreateTask routing', async () => {
    const chatService = {
      prepareBlockerEscalation: jest.fn().mockResolvedValue({
        taskPreview: { pendingId: 'pending_linear' },
      }),
    };
    const controller = new BlockerEscalationInternalController(chatService as never);

    await controller.prepare('test-internal-key', {
      userId: 'user_1',
      userEmail: 'user@example.com',
      organizationId: 'org_1',
      blockerId: 'blocker_1',
      blockerTitle: 'API dependency blocked',
      projectId: 'proj_1',
      provider: 'linear',
    });

    expect(chatService.prepareBlockerEscalation).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ provider: 'LINEAR' }),
    );
  });

  it('rejects requests without a valid internal service key', async () => {
    const controller = new BlockerEscalationInternalController({
      prepareBlockerEscalation: jest.fn(),
    } as never);

    await expect(
      controller.prepare(undefined, {
        userId: 'user_1',
        userEmail: 'user@example.com',
        organizationId: 'org_1',
        blockerId: 'blocker_1',
        blockerTitle: 'Blocked',
        projectId: 'proj_1',
        provider: 'linear',
      }),
    ).rejects.toEqual(new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED));
  });
});
