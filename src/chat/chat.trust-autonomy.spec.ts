jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { AutonomyDecision } from '../common';
import type { PendingCreateEmail } from './pending-action.types';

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

const pendingEmail: PendingCreateEmail = {
  action: 'create_email',
  userId: userContext.userId,
  organizationId: userContext.organizationId,
  createdAt: '2026-05-16T12:00:00.000Z',
  payload: {
    to: ['someone@example.com'],
    subject: 'Private subject',
    body: 'Private email body',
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

  it('records external email outcomes without message content', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.recordTrustOutcomeForPending(
      userContext,
      pendingEmail,
      'dismissed',
      { body: 'Edited private email body' },
      false,
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      outcome: 'dismissed',
      actionKind: 'email.create_draft',
      surface: 'meeting_chat',
      toolRisk: 'mutate_external',
      provider: 'gmail',
      targetType: 'email',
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
      pendingEmail,
      { body: undefined },
      false,
      undefined,
      { type: 'email_created' },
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
      pendingEmail,
      { body: 'Edited private email body' },
      false,
      undefined,
      { type: 'email_created' },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'edited',
        metadata: expect.objectContaining({ modificationCount: 1 }),
      }),
    );
  });
});
