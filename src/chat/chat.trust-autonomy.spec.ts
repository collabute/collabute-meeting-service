jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { AutonomyDecision } from '../common';
import type { PendingSendSlackMessage } from './pending-action.types';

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
    return harness;
  }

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

  it('records confirmations without edits as accepted', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.finalizeConfirmedPendingAction(
      userContext,
      pendingSlack,
      { text: undefined },
      false,
      undefined,
      { type: 'slack_message_sent', action: 'send' },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'accepted',
        metadata: expect.objectContaining({ modificationCount: 0 }),
      }),
    );
  });

  it('records edited confirmations with their modification count', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.finalizeConfirmedPendingAction(
      userContext,
      pendingSlack,
      { text: 'Edited private Slack text' },
      false,
      undefined,
      { type: 'slack_message_sent', action: 'send' },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'edited',
        metadata: expect.objectContaining({ modificationCount: 1 }),
      }),
    );
  });
});
