import type { ConfigService } from '@nestjs/config';
import { GatewayMemoryClient } from './gateway-memory.client';

function config(): ConfigService {
  return {
    get: jest.fn((key: string) => {
      if (key === 'API_GATEWAY_URL') return 'https://gateway.example';
      if (key === 'INTERNAL_SERVICE_KEY') return 'internal-key';
      return undefined;
    }),
  } as unknown as ConfigService;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A fetch that only settles when its request is aborted. */
function hangingFetch(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch').mockImplementation(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      }),
  );
}

const forgetRequest = { userId: 'user-1', organizationId: 'org-1', conversationId: 'conv-1' };

describe('GatewayMemoryClient', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('forgetConversation', () => {
    it('waits past the 5s default, since the gateway may wait 15s for Memgraph', async () => {
      jest.useFakeTimers();
      const fetchMock = hangingFetch();
      const client = new GatewayMemoryClient(config());

      let settled: boolean | undefined;
      const result = client.forgetConversation(forgetRequest).then((value) => {
        settled = value;
        return value;
      });

      await jest.advanceTimersByTimeAsync(15_000);
      expect(settled).toBeUndefined();
      const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal;
      expect(signal?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(5_000);
      await expect(result).resolves.toBe(false);
      expect(signal?.aborted).toBe(true);
    });

    it('confirms a forget the gateway answered within the timeout', async () => {
      const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(json({ ok: true }));

      await expect(new GatewayMemoryClient(config()).forgetConversation(forgetRequest)).resolves.toBe(
        true,
      );
      expect(String(fetchMock.mock.calls[0][0])).toBe(
        'https://gateway.example/internal/context/memory/forget-conversation',
      );
    });
  });

  describe('getMemory', () => {
    it('sends the purpose and keeps the memory index the gateway returned', async () => {
      const memoryIndex = {
        entries: [{ name: 'prefers-mornings', description: 'Morning meetings', type: 'preference' }],
        text: 'prefers-mornings (preference): Morning meetings',
        total: 1,
        truncated: false,
      };
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(json({ systemPromptAddendum: 'x', memoryIndex }));

      const response = await new GatewayMemoryClient(config()).getMemory({
        userId: 'user-1',
        organizationId: 'org-1',
        intentType: 'qa',
        purpose: 'background',
      });

      expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toMatchObject({
        intentType: 'qa',
        purpose: 'background',
      });
      expect(response.memoryIndex).toEqual(memoryIndex);
    });

    it('leaves the memory index out when the gateway sent none', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(json({ systemPromptAddendum: 'x' }));

      const response = await new GatewayMemoryClient(config()).getMemory({
        userId: 'user-1',
        organizationId: 'org-1',
        intentType: 'chat',
      });

      expect(response).not.toHaveProperty('memoryIndex');
    });
  });
});
