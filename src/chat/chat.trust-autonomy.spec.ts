jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { AutonomyDecision } from '../common';
import type { PendingSendSlackMessage, PendingTaskAction } from './pending-action.types';

const userContext = {
  userId: 'user-1',
  organizationId: 'org-1',
  userEmail: 'person@example.com',
};

const highTrustDecision: AutonomyDecision = {
  allowed: true,
  mode: 'auto_execute',
  reason: 'High trust and reversible low-risk action.',
  reasons: ['High trust allows reversible task actions to proceed.'],
  trust: {
    score: 84,
    level: 'high',
    policy: 'auto_execute_reversible',
    reasons: ['Most recent suggestions were accepted without edits.'],
    outcomes: {
      accepted: 8,
      edited: 0,
      dismissed: 0,
      total: 8,
      windowDays: 30,
    },
    requirements: {
      minOutcomesRequired: 6,
      minActiveDaysRequired: 2,
    },
  },
};

const lowTrustDecision: AutonomyDecision = {
  allowed: false,
  mode: 'ask_first',
  reason: 'Current trust policy still requires confirmation.',
  reasons: ['Dismissed suggestions reduce autonomy until acceptance improves.'],
  trust: {
    score: 41,
    level: 'low',
    policy: 'ask_first',
    reasons: ['Dismissed suggestions reduce autonomy until acceptance improves.'],
    outcomes: {
      accepted: 1,
      edited: 1,
      dismissed: 6,
      total: 8,
      windowDays: 30,
    },
    requirements: {
      minOutcomesRequired: 6,
      minActiveDaysRequired: 2,
    },
  },
};

const pendingTask: PendingTaskAction = {
  action: 'update',
  userId: userContext.userId,
  organizationId: userContext.organizationId,
  providerType: 'COLLABUTE',
  createdAt: '2026-05-16T12:00:00.000Z',
  payload: {
    taskId: 'task-1',
    currentValues: { title: 'Private current title' },
    proposedChanges: { title: 'Private proposed title' },
  },
};

const pendingSlack: PendingSendSlackMessage = {
  action: 'send_slack_message',
  userId: userContext.userId,
  organizationId: userContext.organizationId,
  createdAt: '2026-05-16T12:00:00.000Z',
  payload: {
    channelId: 'C123',
    text: 'Private Slack message',
  },
};

describe('ChatService trust autonomy helpers', () => {
  function createHarness(decision: AutonomyDecision) {
    const harness = Object.create(ChatService.prototype) as any;
    harness.gatewayMemory = {
      evaluateTrust: jest.fn().mockResolvedValue(decision),
      recordTrustOutcome: jest.fn().mockResolvedValue({ recorded: 1 }),
    };
    harness.redis = {
      isAvailable: jest.fn(() => true),
    };
    harness.executeConfirmAction = jest.fn().mockResolvedValue({
      type: 'task_executed',
      action: 'update',
    });
    return harness;
  }

  it('returns a confirmation preview when trust is low', async () => {
    const harness = createHarness(lowTrustDecision);
    const preview = {
      type: 'task_preview',
      action: 'update',
      pendingId: 'pending-1',
      requiresConfirmation: true,
    };

    await expect(
      harness.maybeAutoExecutePreparedTaskAction(userContext, 'pending-1', pendingTask, preview),
    ).resolves.toMatchObject({
      ...preview,
      requiresConfirmation: true,
      trustLevel: 'low',
      autonomyDecision: lowTrustDecision,
    });
    expect(harness.executeConfirmAction).not.toHaveBeenCalled();
  });

  it('auto-executes only by routing high-trust task actions through confirmAction', async () => {
    const harness = createHarness(highTrustDecision);

    await expect(
      harness.maybeAutoExecutePreparedTaskAction(userContext, 'pending-1', pendingTask, {
        type: 'task_preview',
        pendingId: 'pending-1',
      }),
    ).resolves.toMatchObject({
      type: 'task_executed',
      action: 'update',
      requiresConfirmation: false,
      trustLevel: 'high',
    });
    expect(harness.executeConfirmAction).toHaveBeenCalledWith(userContext, {
      pendingId: 'pending-1',
      confirmed: true,
      modifications: {},
      autoExecuted: true,
      autonomyDecision: highTrustDecision,
    });
  });

  it('records external Slack outcomes without message content', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.recordTrustOutcomeForPending(
      userContext,
      pendingSlack,
      'dismissed',
      { text: 'Edited private Slack text' },
      false,
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      outcome: 'dismissed',
      actionKind: 'slack.send_message',
      surface: 'meeting_chat',
      toolRisk: 'mutate_external',
      provider: 'slack',
      targetType: 'slack_message',
      autoExecuted: false,
      metadata: {
        modificationCount: 1,
        isBulkAction: false,
        itemCount: 1,
      },
    });
  });

  it('records unchanged full-field task confirmations as accepted', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.finalizeConfirmedPendingAction(
      userContext,
      pendingTask,
      {
        title: 'Private proposed title',
        description: undefined,
        priority: undefined,
        dueDate: undefined,
      },
      false,
      undefined,
      { type: 'task_executed', action: 'update' },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'accepted',
        metadata: expect.objectContaining({ modificationCount: 0 }),
      }),
    );
  });

  it('records changed task confirmations as edited with meaningful modification count', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.finalizeConfirmedPendingAction(
      userContext,
      pendingTask,
      {
        title: 'Private edited title',
        description: undefined,
      },
      false,
      undefined,
      { type: 'task_executed', action: 'update' },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'edited',
        metadata: expect.objectContaining({ modificationCount: 1 }),
      }),
    );
  });
});
