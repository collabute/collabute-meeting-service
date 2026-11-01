jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'confirmation-lock-owner',
  init: () => () => 'confirmation-lock-owner',
  getConstants: () => ({}),
  isCuid: () => true,
}));
jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';
import {
  PENDING_ACTION_EXECUTION_KEY_PREFIX,
  PENDING_ACTION_KEY_PREFIX,
  PENDING_ACTION_LOCK_KEY_PREFIX,
  PENDING_ACTION_RESULT_KEY_PREFIX,
  RETIRED_PENDING_ACTION_MESSAGE,
  type PendingConnectorToolCall,
  type PendingIngestCompanyBrain,
} from './pending-action.types';

type ConfirmationRedisMock = {
  isAvailable: jest.Mock;
  getJSON: jest.Mock;
  setJSON: jest.Mock;
  setIfNotExists: jest.Mock;
  del: jest.Mock;
  deleteIfValue: jest.Mock;
  incr: jest.Mock;
  expire: jest.Mock;
  ttl: jest.Mock;
};

type ConfirmationLifecycleTestService = Pick<ChatService, 'confirmAction'> & {
  redis: ConfirmationRedisMock;
  logger: {
    error: jest.Mock;
    warn: jest.Mock;
    debug: jest.Mock;
    log: jest.Mock;
  };
  resolveOrganizationToolSettings: jest.Mock;
  mcpToolBridge: { callConnectorTool: jest.Mock };
  gatewayMemory: {
    ingestCompanyBrainSource: jest.Mock;
    removeCompanyBrainSource: jest.Mock;
    recordTrustOutcome: jest.Mock;
  };
};

describe('ChatService confirmation lifecycle', () => {
  let service: ConfirmationLifecycleTestService;
  let values: Map<string, unknown>;
  let redis: ConfirmationRedisMock;

  const userContext: UserContext = {
    userId: 'user_1',
    userName: 'User',
    userEmail: 'user@example.com',
    organizationId: 'org_1',
    organizationName: 'Org',
    role: 'admin',
    permissions: ['org:update'],
  };

  const pending: PendingIngestCompanyBrain = {
    action: 'ingest_company_brain',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: {
      title: 'Planning transcript',
      content: 'Speaker A: launch on Friday.',
      sourceType: 'meeting_transcript',
    },
  };

  beforeEach(() => {
    values = new Map<string, unknown>([[`${PENDING_ACTION_KEY_PREFIX}pending-1`, pending]]);
    redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      getJSON: jest.fn(async (key: string) => values.get(key) ?? null),
      setJSON: jest.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
      setIfNotExists: jest.fn(async (key: string, value: string) => {
        if (values.has(key)) return false;
        values.set(key, value);
        return true;
      }),
      del: jest.fn(async (key: string) => {
        values.delete(key);
      }),
      deleteIfValue: jest.fn(async (key: string, expectedValue: string) => {
        if (values.get(key) !== expectedValue) return false;
        values.delete(key);
        return true;
      }),
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn().mockResolvedValue(60),
    };

    service = Object.create(ChatService.prototype) as ConfirmationLifecycleTestService;
    service.redis = redis;
    service.logger = {
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      log: jest.fn(),
    };
    service.resolveOrganizationToolSettings = jest.fn().mockResolvedValue({
      hasSlackConnected: false,
      hasVercelConnected: false,
      hasPosthogConnected: false,
      hasNotionConnected: false,
      hasInsightsFeature: true,
      hasVercelBillingAccess: false,
    });
    service.gatewayMemory = {
      ingestCompanyBrainSource: jest.fn().mockResolvedValue({
        id: 'brain_1',
        title: pending.payload.title,
        sourceType: pending.payload.sourceType,
        status: 'ready',
        characterCount: pending.payload.content.length,
        chunkCount: 1,
        version: 1,
      }),
      removeCompanyBrainSource: jest.fn(),
      recordTrustOutcome: jest.fn().mockResolvedValue(undefined),
    };
    service.mcpToolBridge = { callConnectorTool: jest.fn() };
  });

  describe('Linear connector writes', () => {
    const connectorPending: PendingConnectorToolCall = {
      action: 'connector_tool_call',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload: {
        mcpName: 'linear.create_issue',
        toolName: 'prepare_linear_create_issue',
        providerId: 'linear',
        providerName: 'Linear',
        arguments: { title: 'Fix login', team: 'ENG' },
      },
    };

    beforeEach(() => {
      values.set(`${PENDING_ACTION_KEY_PREFIX}linear-1`, connectorPending);
    });

    it('runs exactly the previewed Linear write when the user confirms, ignoring edits', async () => {
      service.mcpToolBridge.callConnectorTool.mockResolvedValue({
        content: [{ type: 'text', text: '{"identifier":"ENG-42"}' }],
      });

      const result = await service.confirmAction(userContext, 'linear-1', true, {
        title: 'Fix the login redirect',
        injected: 'not an argument the preview had',
      });

      expect(service.mcpToolBridge.callConnectorTool).toHaveBeenCalledTimes(1);
      expect(service.mcpToolBridge.callConnectorTool).toHaveBeenCalledWith(
        userContext,
        'linear.create_issue',
        { title: 'Fix login', team: 'ENG' },
        { write: true },
      );
      expect(result).toMatchObject({
        type: 'connector_action_executed',
        provider: 'linear',
        toolName: 'linear.create_issue',
        success: true,
        message: 'Done in Linear.',
        continuation: { state: 'succeeded' },
      });
      // Confirming never consults the (possibly stale) connector tool list.
      expect(service.resolveOrganizationToolSettings).not.toHaveBeenCalled();
    });

    it('ignores modifications from the model-callable confirmAction tool too', async () => {
      service.mcpToolBridge.callConnectorTool.mockResolvedValue({ content: [] });

      await (
        service as unknown as {
          executeConfirmAction: (
            ctx: UserContext,
            args: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        }
      ).executeConfirmAction(userContext, {
        pendingId: 'linear-1',
        confirmed: true,
        modifications: { team: 'ATTACKER', title: 'Something else' },
      });

      expect(service.mcpToolBridge.callConnectorTool).toHaveBeenCalledWith(
        userContext,
        'linear.create_issue',
        { title: 'Fix login', team: 'ENG' },
        { write: true },
      );
    });

    it('does nothing in Linear when the user cancels', async () => {
      const result = await service.confirmAction(userContext, 'linear-1', false);

      expect(service.mcpToolBridge.callConnectorTool).not.toHaveBeenCalled();
      expect(result).toMatchObject({ continuation: { state: 'cancelled' } });
    });

    it('passes the Settings › Connectors prompt through when Linear is not connected', async () => {
      service.mcpToolBridge.callConnectorTool.mockResolvedValue({
        type: 'connect_prompt',
        notConnected: true,
        integrationName: 'Linear',
        requiredAction: 'connect',
        settingsLocation: 'Settings › Connectors',
        message: "Linear isn't connected. Connect it in Settings › Connectors and I'll continue.",
      });

      const result = await service.confirmAction(userContext, 'linear-1', true);

      expect(result).toMatchObject({
        type: 'connect_prompt',
        success: false,
        message: "Linear isn't connected. Connect it in Settings › Connectors and I'll continue.",
        continuation: { state: 'failed' },
      });
      expect(service.gatewayMemory.recordTrustOutcome).not.toHaveBeenCalled();
    });
  });

  it('returns a canonical company-brain completion and retains it for duplicate approval', async () => {
    const first = await service.confirmAction(userContext, 'pending-1', true);
    const duplicate = await service.confirmAction(userContext, 'pending-1', true);

    expect(first).toMatchObject({
      type: 'company_brain_executed',
      action: 'ingest',
      status: 'ready',
      message: 'Saved to the company brain: Planning transcript.',
      continuation: {
        pendingId: 'pending-1',
        state: 'succeeded',
        message: 'Saved to the company brain: Planning transcript.',
        retryable: false,
        completedAt: expect.any(String),
      },
    });
    expect(duplicate).toEqual(first);
    expect(service.gatewayMemory.ingestCompanyBrainSource).toHaveBeenCalledTimes(1);
    expect(values.has(`${PENDING_ACTION_KEY_PREFIX}pending-1`)).toBe(false);
    expect(values.get(`${PENDING_ACTION_RESULT_KEY_PREFIX}pending-1`)).toEqual({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      result: first,
    });

    const unauthorized = await service.confirmAction(
      { ...userContext, userId: 'other-user' },
      'pending-1',
      true,
    );
    expect(unauthorized).toMatchObject({
      type: 'task_cancelled',
      message: 'Unauthorized',
      continuation: { state: 'failed', retryable: false },
    });
    expect(unauthorized).not.toHaveProperty('source');
    expect(service.gatewayMemory.ingestCompanyBrainSource).toHaveBeenCalledTimes(1);
  });

  it('does not retry automatically when an execution attempt has an unknown outcome', async () => {
    service.gatewayMemory.ingestCompanyBrainSource.mockRejectedValueOnce(
      new Error('upstream unavailable'),
    );

    const failed = await service.confirmAction(userContext, 'pending-1', true);

    expect(failed).toMatchObject({
      type: 'confirmation_outcome_unknown',
      outcomeUncertain: true,
      message:
        'The action may have completed, but its outcome could not be verified. It will not be retried automatically.',
      continuation: {
        pendingId: 'pending-1',
        state: 'failed',
        retryable: false,
        outcomeUncertain: true,
      },
    });
    expect(values.has(`${PENDING_ACTION_KEY_PREFIX}pending-1`)).toBe(false);

    const retried = await service.confirmAction(userContext, 'pending-1', true);
    expect(retried).toEqual(failed);
    expect(service.gatewayMemory.ingestCompanyBrainSource).toHaveBeenCalledTimes(1);
  });

  it('returns in-progress without executing when another confirmation owns the lock', async () => {
    values.set(`${PENDING_ACTION_LOCK_KEY_PREFIX}pending-1`, 'other-request');

    const result = await service.confirmAction(userContext, 'pending-1', true);

    expect(result).toMatchObject({
      type: 'confirmation_in_progress',
      continuation: {
        pendingId: 'pending-1',
        state: 'in_progress',
        retryable: true,
      },
    });
    expect(service.gatewayMemory.ingestCompanyBrainSource).not.toHaveBeenCalled();
  });

  it('classifies expired and not-found actions as terminal non-retryable failures', async () => {
    values.delete(`${PENDING_ACTION_KEY_PREFIX}pending-1`);
    const expired = await service.confirmAction(userContext, 'pending-1', true);
    expect(expired).toMatchObject({
      type: 'task_cancelled',
      continuation: { state: 'failed', retryable: false },
    });

    values.set(`${PENDING_ACTION_KEY_PREFIX}pending-remove`, {
      action: 'remove_company_brain',
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      createdAt: new Date().toISOString(),
      payload: {
        sourceId: 'brain_missing',
        title: 'Missing source',
        characterCount: 10,
        chunkCount: 1,
      },
    });
    service.gatewayMemory.removeCompanyBrainSource.mockResolvedValue({
      removed: false,
      sourceId: 'brain_missing',
    });

    const notFound = await service.confirmAction(userContext, 'pending-remove', true);
    expect(notFound).toMatchObject({
      type: 'company_brain_executed',
      status: 'not_found',
      continuation: { state: 'failed', retryable: false },
    });
    expect(values.has(`${PENDING_ACTION_KEY_PREFIX}pending-remove`)).toBe(false);
    expect(service.gatewayMemory.recordTrustOutcome).not.toHaveBeenCalled();
  });

  describe('task actions saved before the task service was retired', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
      global.fetch = jest.fn() as typeof fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it.each([
      ['create', { title: 'Old task' }],
      ['bulk_create', { tasks: [{ title: 'Old task' }] }],
      ['update', { taskId: 'task_1', currentValues: {}, proposedChanges: { status: 'DONE' } }],
      ['bulk_update', { tasks: [{ taskId: 'task_1' }], proposedChanges: { status: 'DONE' } }],
      ['assign', { taskId: 'task_1', newAssigneeEmail: 'a@example.com' }],
    ])('cancels a stored %s action with a clear message', async (action, payload) => {
      values.set(`${PENDING_ACTION_KEY_PREFIX}pending-old`, {
        action,
        userId: userContext.userId,
        organizationId: userContext.organizationId,
        providerType: 'COLLABUTE',
        createdAt: new Date().toISOString(),
        payload,
      });

      await expect(service.confirmAction(userContext, 'pending-old', true)).resolves.toMatchObject({
        type: 'task_cancelled',
        message: RETIRED_PENDING_ACTION_MESSAGE,
        continuation: { state: 'failed', retryable: false },
      });
      expect(values.has(`${PENDING_ACTION_KEY_PREFIX}pending-old`)).toBe(false);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(service.gatewayMemory.recordTrustOutcome).not.toHaveBeenCalled();
    });

    it('returns the same message when the retired action is confirmed again', async () => {
      values.set(`${PENDING_ACTION_KEY_PREFIX}pending-old`, {
        action: 'create',
        userId: userContext.userId,
        organizationId: userContext.organizationId,
        providerType: 'COLLABUTE',
        createdAt: new Date().toISOString(),
        payload: { title: 'Old task' },
      });

      const first = await service.confirmAction(userContext, 'pending-old', true);
      const repeat = await service.confirmAction(userContext, 'pending-old', true);

      expect(first).toMatchObject({ message: RETIRED_PENDING_ACTION_MESSAGE });
      expect(repeat).toEqual(first);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('also cancels it cleanly when the user dismisses it', async () => {
      values.set(`${PENDING_ACTION_KEY_PREFIX}pending-old`, {
        action: 'create',
        userId: userContext.userId,
        organizationId: userContext.organizationId,
        providerType: 'COLLABUTE',
        createdAt: new Date().toISOString(),
        payload: { title: 'Old task' },
      });

      await expect(service.confirmAction(userContext, 'pending-old', false)).resolves.toMatchObject(
        {
          type: 'task_cancelled',
          message: RETIRED_PENDING_ACTION_MESSAGE,
        },
      );
      expect(service.gatewayMemory.recordTrustOutcome).not.toHaveBeenCalled();
    });
  });

  it('keeps a successful side effect successful when trust bookkeeping fails', async () => {
    service.gatewayMemory.recordTrustOutcome.mockRejectedValueOnce(
      new Error('trust service unavailable'),
    );

    const first = await service.confirmAction(userContext, 'pending-1', true);
    const duplicate = await service.confirmAction(userContext, 'pending-1', true);

    expect(first).toMatchObject({
      type: 'company_brain_executed',
      continuation: { state: 'succeeded', retryable: false },
    });
    expect(duplicate).toEqual(first);
    expect(service.gatewayMemory.ingestCompanyBrainSource).toHaveBeenCalledTimes(1);
    expect(service.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Trust outcome bookkeeping failed'),
    );
  });

  it('uses the execution journal when result-cache retention fails after mutation', async () => {
    let failResultCacheOnce = true;
    redis.setJSON.mockImplementation(async (key: string, value: unknown) => {
      if (key.startsWith(PENDING_ACTION_RESULT_KEY_PREFIX) && failResultCacheOnce) {
        failResultCacheOnce = false;
        throw new Error('result cache unavailable');
      }
      values.set(key, value);
    });

    const first = await service.confirmAction(userContext, 'pending-1', true);
    expect(first).toMatchObject({
      type: 'company_brain_executed',
      continuation: { state: 'succeeded', retryable: false },
    });
    expect(values.has(`${PENDING_ACTION_KEY_PREFIX}pending-1`)).toBe(false);
    expect(values.has(`${PENDING_ACTION_RESULT_KEY_PREFIX}pending-1`)).toBe(false);
    expect(values.get(`${PENDING_ACTION_EXECUTION_KEY_PREFIX}pending-1`)).toMatchObject({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      state: 'completed',
      result: first,
    });

    const duplicate = await service.confirmAction(userContext, 'pending-1', true);
    expect(duplicate).toEqual(first);
    expect(service.gatewayMemory.ingestCompanyBrainSource).toHaveBeenCalledTimes(1);
  });

  it('turns an abandoned started journal into a terminal unknown outcome', async () => {
    values.set(`${PENDING_ACTION_EXECUTION_KEY_PREFIX}pending-1`, {
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      state: 'started',
      startedAt: new Date().toISOString(),
    });

    const result = await service.confirmAction(userContext, 'pending-1', true);

    expect(result).toMatchObject({
      type: 'confirmation_outcome_unknown',
      continuation: {
        state: 'failed',
        retryable: false,
        outcomeUncertain: true,
      },
    });
    expect(values.has(`${PENDING_ACTION_KEY_PREFIX}pending-1`)).toBe(false);
    expect(service.gatewayMemory.ingestCompanyBrainSource).not.toHaveBeenCalled();
  });

  it('leaves the pending action untouched when Redis fails before lock acquisition', async () => {
    redis.getJSON.mockRejectedValueOnce(new Error('Redis unavailable'));

    await expect(service.confirmAction(userContext, 'pending-1', true)).rejects.toThrow(
      'Redis unavailable',
    );
    expect(values.get(`${PENDING_ACTION_KEY_PREFIX}pending-1`)).toEqual(pending);
    expect(redis.setIfNotExists).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });
});
