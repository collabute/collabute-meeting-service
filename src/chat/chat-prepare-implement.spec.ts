jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import type { ChatService } from './chat.service';
import type { UserContext } from './chat.types';
import {
  createTaskForImplementation,
  executePrepareImplementTask,
  resolveTaskId,
} from './chat-prepare-actions';

const userContext: UserContext = {
  userId: 'user_1',
  userName: 'User',
  userEmail: 'user@example.com',
  organizationId: 'org_1',
  organizationName: 'Org',
  role: 'member',
  permissions: ['task:create'],
};

function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe('implement task lookup and creation through the gateway', () => {
  const originalFetch = global.fetch;
  const originalEnv = {
    API_GATEWAY_URL: process.env.API_GATEWAY_URL,
    INTERNAL_SERVICE_KEY: process.env.INTERNAL_SERVICE_KEY,
  };

  let fetchMock: jest.Mock;
  let svc: {
    logger: { error: jest.Mock };
    redis: { isAvailable: jest.Mock; setJSON: jest.Mock };
    resolveTaskId: (context: UserContext, identifier: string) => ReturnType<typeof resolveTaskId>;
  };

  beforeEach(() => {
    process.env.API_GATEWAY_URL = 'http://gateway.test/';
    process.env.INTERNAL_SERVICE_KEY = 'internal-key';
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    svc = {
      logger: { error: jest.fn() },
      redis: {
        isAvailable: jest.fn().mockReturnValue(true),
        setJSON: jest.fn().mockResolvedValue(undefined),
      },
      resolveTaskId: (context, identifier) =>
        resolveTaskId(svc as unknown as ChatService, context, identifier),
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const asService = () => svc as unknown as ChatService;

  describe('resolveTaskId', () => {
    it('looks up a key on the gateway with signed internal headers', async () => {
      fetchMock.mockResolvedValue(
        response(200, {
          task: {
            id: 'task_1',
            externalKey: 'ENG-123',
            title: 'Fix login',
            providerType: 'LINEAR',
          },
        }),
      );

      await expect(resolveTaskId(asService(), userContext, ' ENG-123 ')).resolves.toEqual({
        taskId: 'task_1',
        taskKey: 'ENG-123',
        title: 'Fix login',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://gateway.test/internal/external-tasks/ENG-123');
      const headers = init.headers as Record<string, string>;
      expect(headers).toMatchObject({
        'x-internal-key': 'internal-key',
        'x-internal-service-key': 'internal-key',
        'x-user-id': 'user_1',
        'x-organization-id': 'org_1',
        'x-user-email': 'user@example.com',
      });
      expect(headers['x-collabute-internal-context']).toEqual(expect.any(String));
    });

    it('encodes an internal id in the path', async () => {
      fetchMock.mockResolvedValue(response(200, { task: { id: 'abc/def' } }));

      await expect(resolveTaskId(asService(), userContext, 'abc/def')).resolves.toEqual({
        taskId: 'abc/def',
        taskKey: undefined,
        title: undefined,
      });
      expect(fetchMock.mock.calls[0][0]).toBe(
        'http://gateway.test/internal/external-tasks/abc%2Fdef',
      );
    });

    it('returns null on 404 without logging an error', async () => {
      fetchMock.mockResolvedValue(response(404, { message: 'Not found' }));

      await expect(resolveTaskId(asService(), userContext, 'ENG-404')).resolves.toBeNull();
      expect(svc.logger.error).not.toHaveBeenCalled();
    });

    it('returns null and logs when the gateway fails', async () => {
      fetchMock.mockResolvedValue(response(500, {}));

      await expect(resolveTaskId(asService(), userContext, 'ENG-1')).resolves.toBeNull();
      expect(svc.logger.error).toHaveBeenCalled();
    });

    it('does not call anything when the gateway is not configured', async () => {
      delete process.env.API_GATEWAY_URL;

      await expect(resolveTaskId(asService(), userContext, 'ENG-1')).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not call anything for a blank identifier', async () => {
      await expect(resolveTaskId(asService(), userContext, '   ')).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('createTaskForImplementation', () => {
    it('creates the task on the gateway', async () => {
      fetchMock.mockResolvedValue(
        response(201, {
          task: {
            id: 'task_new',
            externalKey: 'COL-12',
            title: 'Add typecheck',
            providerType: 'COLLABUTE',
          },
        }),
      );

      await expect(
        createTaskForImplementation(asService(), userContext, 'Add typecheck', 'Add a command'),
      ).resolves.toEqual({ taskId: 'task_new', taskKey: 'COL-12' });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://gateway.test/internal/external-tasks');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        title: 'Add typecheck',
        description: 'Add a command',
      });
      expect(init.headers).toMatchObject({
        'Content-Type': 'application/json',
        'x-internal-key': 'internal-key',
        'x-organization-id': 'org_1',
      });
    });

    it('returns an error when the gateway refuses', async () => {
      fetchMock.mockResolvedValue(response(400, { message: 'bad' }));

      await expect(
        createTaskForImplementation(asService(), userContext, 'Add typecheck'),
      ).resolves.toEqual({ error: 'Failed to create a task for this implementation' });
    });

    it('returns an error when the reply has no task id', async () => {
      fetchMock.mockResolvedValue(response(201, { task: {} }));

      await expect(
        createTaskForImplementation(asService(), userContext, 'Add typecheck'),
      ).resolves.toEqual({ error: 'Failed to create a task for this implementation' });
    });

    it('returns an error without calling when the internal key is missing', async () => {
      delete process.env.INTERNAL_SERVICE_KEY;

      await expect(
        createTaskForImplementation(asService(), userContext, 'Add typecheck'),
      ).resolves.toEqual({ error: 'Task creation is not available' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('executePrepareImplementTask', () => {
    it('errors when title and prompt are empty', async () => {
      await expect(executePrepareImplementTask(asService(), userContext, {})).resolves.toEqual({
        type: 'implementation_preview',
        error: 'Describe the work to implement.',
        requiresConfirmation: true,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(svc.redis.setJSON).not.toHaveBeenCalled();
    });

    it('creates a task when no identifier is given', async () => {
      fetchMock.mockResolvedValue(
        response(201, { task: { id: 'task_new', externalKey: 'COL-12', title: 'Add typecheck' } }),
      );

      await expect(
        executePrepareImplementTask(asService(), userContext, {
          title: 'Add typecheck',
          prompt: 'Add a typecheck command',
        }),
      ).resolves.toEqual({
        type: 'implementation_preview',
        pendingId: 'mock-id',
        confirmationState: 'pending',
        taskId: 'task_new',
        taskKey: 'COL-12',
        title: 'Add typecheck',
        suggestedRepo: undefined,
        suggestedProvider: undefined,
        suggestedBranch: undefined,
        requiresConfirmation: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(svc.redis.setJSON).toHaveBeenCalledWith(
        expect.stringContaining('mock-id'),
        expect.objectContaining({
          action: 'implement',
          payload: expect.objectContaining({
            taskId: 'task_new',
            taskKey: 'COL-12',
            title: 'Add typecheck',
          }),
        }),
        expect.any(Number),
      );
    });

    it('resolves a named key with one gateway call and uses its title', async () => {
      fetchMock.mockResolvedValue(
        response(200, { task: { id: 'task_1', externalKey: 'ENG-123', title: 'Existing issue' } }),
      );

      await expect(
        executePrepareImplementTask(asService(), userContext, {
          taskIdentifier: 'ENG-123',
          repo: 'acme/web',
          provider: 'cursor',
          branch: 'main',
        }),
      ).resolves.toEqual({
        type: 'implementation_preview',
        pendingId: 'mock-id',
        confirmationState: 'pending',
        taskId: 'task_1',
        taskKey: 'ENG-123',
        title: 'Existing issue',
        suggestedRepo: 'acme/web',
        suggestedProvider: 'cursor',
        suggestedBranch: 'main',
        requiresConfirmation: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        'http://gateway.test/internal/external-tasks/ENG-123',
      );
    });

    it('uses the default identifier when none is passed', async () => {
      fetchMock.mockResolvedValue(response(200, { task: { id: 'task_9', externalKey: 'COL-9' } }));

      const result = await executePrepareImplementTask(asService(), userContext, {}, 'COL-9');
      expect(result).toEqual(expect.objectContaining({ taskId: 'task_9', taskKey: 'COL-9' }));
    });

    it('reports a task the gateway cannot find', async () => {
      fetchMock.mockResolvedValue(response(404, {}));

      await expect(
        executePrepareImplementTask(asService(), userContext, { taskIdentifier: 'ENG-404' }),
      ).resolves.toEqual({
        type: 'implementation_preview',
        error: 'Task "ENG-404" not found',
        requiresConfirmation: true,
      });
      expect(svc.redis.setJSON).not.toHaveBeenCalled();
    });

    it('drops an unknown provider instead of guessing one', async () => {
      fetchMock.mockResolvedValue(response(200, { task: { id: 'task_1', externalKey: 'ENG-1' } }));

      const result = await executePrepareImplementTask(asService(), userContext, {
        taskIdentifier: 'ENG-1',
        provider: 'copilot',
      });
      expect(result).toEqual(expect.objectContaining({ pendingId: 'mock-id' }));
      expect(result.suggestedProvider).toBeUndefined();
    });
  });
});
