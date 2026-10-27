import { EventEmitter } from 'node:events';
import { HttpException } from '@nestjs/common';
import { ChatArtifactsInternalController } from './chat-artifacts.internal.controller';

jest.mock('./artifact-generation.service', () => ({ ArtifactGenerationService: class {} }));
jest.mock('./chat-artifacts.service', () => ({ ChatArtifactsService: class {} }));

const KEY = 'k'.repeat(40);

function makeRes() {
  const res = Object.assign(new EventEmitter(), {
    lines: [] as unknown[],
    writableEnded: false,
    status: jest.fn(),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => {
      res.lines.push(JSON.parse(chunk));
      return true;
    }),
    end: jest.fn(() => {
      res.writableEnded = true;
    }),
  });
  return res;
}

const summary = {
  artifactId: 'art_abc',
  kind: 'pdf' as const,
  title: 'Plan',
  version: 1,
  mimeType: 'application/pdf',
  sizeBytes: 10,
  status: 'ready' as const,
  hasFile: true,
};

const body = {
  userId: 'user_1',
  organizationId: 'org_1',
  conversationId: 'task:task_1',
  toolCallId: 'call_1',
  kind: 'pdf',
  title: 'Plan',
  brief: 'A one-page plan',
  surface: 'task-chat',
};

describe('ChatArtifactsInternalController', () => {
  const previousKey = process.env.INTERNAL_SERVICE_KEY;
  let generation: { createArtifact: jest.Mock };
  let artifacts: { listForConversation: jest.Mock; listHistoryForConversation: jest.Mock };
  let controller: InstanceType<typeof ChatArtifactsInternalController>;

  beforeEach(() => {
    process.env.INTERNAL_SERVICE_KEY = KEY;
    generation = { createArtifact: jest.fn() };
    artifacts = { listForConversation: jest.fn(), listHistoryForConversation: jest.fn() };
    controller = new ChatArtifactsInternalController(generation as never, artifacts as never);
  });

  afterAll(() => {
    process.env.INTERNAL_SERVICE_KEY = previousKey;
  });

  it('rejects a wrong service key', async () => {
    await expect(controller.generate('wrong', body, makeRes() as never)).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(generation.createArtifact).not.toHaveBeenCalled();
  });

  it('streams progress lines, then the result', async () => {
    generation.createArtifact.mockImplementation(async (request) => {
      request.emit({
        type: 'artifact',
        artifact: {
          toolCallId: 'call_1',
          kind: 'pdf',
          title: 'Plan',
          version: 1,
          status: 'generating',
        },
      });
      return summary;
    });
    const res = makeRes();

    await controller.generate(KEY, body, res as never);

    expect(generation.createArtifact).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_1',
        conversationId: 'task:task_1',
        toolCallId: 'call_1',
        abortSignal: expect.any(AbortSignal),
      }),
    );
    expect(res.lines).toEqual([
      expect.objectContaining({ type: 'artifact' }),
      { type: 'result', artifact: summary },
    ]);
    expect(res.end).toHaveBeenCalled();
  });

  it('aborts the generation when the caller hangs up', async () => {
    let signal: AbortSignal | undefined;
    const res = makeRes();
    generation.createArtifact.mockImplementation(async (request) => {
      signal = request.abortSignal;
      res.emit('close');
      return summary;
    });

    await controller.generate(KEY, body, res as never);

    expect(signal?.aborted).toBe(true);
  });

  it('ends with an error line when generation throws', async () => {
    generation.createArtifact.mockRejectedValue(new Error('boom'));
    const res = makeRes();

    await controller.generate(KEY, body, res as never);

    expect(res.lines).toEqual([{ type: 'error', error: 'The file could not be created.' }]);
  });

  it('lists every version for history and stamps createdAt', async () => {
    artifacts.listHistoryForConversation.mockResolvedValue([
      {
        id: 'art_abc',
        kind: 'pdf',
        title: 'Plan',
        version: 1,
        mimeType: 'application/pdf',
        sizeBytes: 10,
        status: 'ready',
        error: null,
        fileKey: 'k',
        createdAt: new Date('2026-10-27T10:00:00Z'),
      },
    ]);

    const result = await controller.list(KEY, {
      userId: 'user_1',
      organizationId: 'org_1',
      conversationId: 'task:task_1',
      scope: 'history',
    });

    expect(artifacts.listHistoryForConversation).toHaveBeenCalledWith('task:task_1', {
      userId: 'user_1',
      organizationId: 'org_1',
    });
    expect(result.artifacts).toEqual([{ ...summary, createdAt: '2026-10-27T10:00:00.000Z' }]);
  });
});
