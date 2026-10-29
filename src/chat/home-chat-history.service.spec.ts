import { NotFoundException } from '@nestjs/common';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

import { buildHomeChatResumeHistory, HomeChatHistoryService } from './home-chat-history.service';

function createDbMock() {
  const pendingResults: unknown[] = [];
  const db: Record<string, jest.Mock> = {};

  for (const method of ['select', 'from', 'where', 'insert', 'update', 'delete', 'values', 'set']) {
    db[method] = jest.fn(() => db);
  }

  db.limit = jest.fn(async () => pendingResults.shift());
  db.orderBy = jest.fn(() => ({
    limit: db.limit,
    then: (resolve: (value: unknown) => void, reject?: (reason: unknown) => void) => {
      void Promise.resolve(pendingResults.shift()).then(resolve, reject);
    },
  }));
  db.values = jest.fn(async () => undefined);

  return {
    db,
    queueResult(value: unknown) {
      pendingResults.push(value);
    },
  };
}

describe('HomeChatHistoryService', () => {
  let db: Record<string, jest.Mock>;
  let queueResult: (value: unknown) => void;
  let service: HomeChatHistoryService;

  beforeEach(() => {
    const mock = createDbMock();
    db = mock.db;
    queueResult = mock.queueResult;
    service = new HomeChatHistoryService({ db } as never);
  });

  it('creates a session and inserts user/assistant messages on first turn', async () => {
    queueResult([]);
    queueResult([{ id: 'conv_1' }]);

    await service.appendTurn({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      userContent: 'What meetings do I have today?',
      assistantContent: 'You have two meetings today.',
    });

    expect(db.insert).toHaveBeenCalledTimes(3);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('updates preview on existing session turns', async () => {
    queueResult([{ id: 'conv_1' }]);
    queueResult([{ id: 'conv_1' }]);

    await service.appendTurn({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      userContent: 'Follow up question',
      assistantContent: 'Here is the follow up.',
    });

    expect(db.update).toHaveBeenCalled();
    expect(db.insert).toHaveBeenCalledTimes(2);
  });

  it('lists sessions newest-created first with a default limit of 50', async () => {
    const createdAt = new Date('2026-05-28T12:00:00.000Z');
    const updatedAt = new Date('2026-05-29T12:00:00.000Z');
    queueResult([
      {
        id: 'conv_1',
        title: 'Latest chat',
        preview: 'Preview',
        createdAt,
        updatedAt,
      },
    ]);

    const sessions = await service.listSessions('user-1', 'org-1');

    expect(db.orderBy).toHaveBeenCalled();
    expect(db.limit).toHaveBeenCalledWith(50);
    expect(sessions).toEqual([
      {
        id: 'conv_1',
        title: 'Latest chat',
        preview: 'Preview',
        createdAt: createdAt.toISOString(),
        updatedAt: updatedAt.toISOString(),
      },
    ]);
  });

  it('prunes sessions beyond the 50 most recent', async () => {
    queueResult(Array.from({ length: 51 }, (_, index) => ({ id: `conv_${index}` })));

    await service.pruneSessions('user-1', 'org-1');

    expect(db.delete).toHaveBeenCalled();
  });

  it('keeps up to 50 sessions', async () => {
    queueResult(Array.from({ length: 50 }, (_, index) => ({ id: `conv_${index}` })));

    await service.pruneSessions('user-1', 'org-1');

    expect(db.delete).not.toHaveBeenCalled();
  });

  it('throws when loading messages for a session owned by another user', async () => {
    queueResult([]);

    await expect(service.getSessionMessages('conv_1', 'user-1', 'org-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('returns ordered messages for the session owner', async () => {
    const createdAt = new Date('2026-05-29T12:00:00.000Z');
    queueResult([{ id: 'conv_1' }]);
    queueResult([
      {
        id: 'msg-1',
        role: 'user',
        content: 'Hello',
        createdAt,
      },
    ]);

    const messages = await service.getSessionMessages('conv_1', 'user-1', 'org-1');

    expect(messages).toEqual([
      {
        id: 'msg-1',
        role: 'user',
        content: 'Hello',
        createdAt: createdAt.toISOString(),
      },
    ]);
  });

  it('returns pasted-text display metadata without mixing it into message content', async () => {
    const createdAt = new Date('2026-05-29T12:00:00.000Z');
    queueResult([{ id: 'conv_1' }]);
    queueResult([
      {
        id: 'msg-1',
        role: 'user',
        content: 'Remember this',
        displayParts: [
          { type: 'pasted_text', label: 'Meeting transcript', text: 'Exact transcript' },
        ],
        createdAt,
      },
    ]);

    const messages = await service.getSessionMessages('conv_1', 'user-1', 'org-1');

    expect(messages[0]).toMatchObject({
      content: 'Remember this',
      displayParts: [
        { type: 'pasted_text', label: 'Meeting transcript', text: 'Exact transcript' },
      ],
    });
  });

  it('keeps structured follow-up suggestion display parts', async () => {
    queueResult([]);
    queueResult([{ id: 'conv_1' }]);

    const followUpPart = {
      type: 'follow_up_suggestions' as const,
      suggestions: ['Draft a ticket', 'Check Vercel'],
    };

    await service.syncSession({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      messages: [
        { role: 'user', content: 'Catch me up' },
        {
          role: 'assistant',
          content: 'Here is the recap.',
          displayParts: [followUpPart],
        },
      ],
    });

    expect(db.values).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: 'Here is the recap.',
          displayParts: [followUpPart],
        }),
      ]),
    );
  });

  it('replaces session messages when syncing a full thread', async () => {
    queueResult([]);
    queueResult([{ id: 'conv_1' }]);

    await service.syncSession({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      messages: [
        {
          role: 'user',
          content: 'First question',
          displayParts: [
            { type: 'pasted_text', label: 'Meeting transcript', text: 'Exact transcript' },
          ],
        },
        { role: 'assistant', content: 'First answer' },
        { role: 'user', content: 'Second question' },
        { role: 'assistant', content: 'Second answer' },
      ],
    });

    expect(db.insert).toHaveBeenCalled();
    expect(db.delete).toHaveBeenCalled();
    expect(db.values).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: 'First question',
          displayParts: [
            { type: 'pasted_text', label: 'Meeting transcript', text: 'Exact transcript' },
          ],
        }),
        expect.objectContaining({
          role: 'assistant',
          displayParts: undefined,
        }),
      ]),
    );
  });

  it('persists and reloads only allowlisted pending assistant confirmation metadata', async () => {
    queueResult([]);
    queueResult([{ id: 'conv_1' }]);

    const confirmationPart = {
      type: 'assistant_confirmation' as const,
      pendingId: 'pending-brain-1',
      artifactType: 'company_brain_preview' as const,
      toolName: 'prepareCompanyBrainIngestion',
      preview: {
        action: 'ingest' as const,
        title: 'Planning transcript',
        description: 'A review-safe summary',
        requiresConfirmation: true,
      },
      confirmationState: 'pending' as const,
    };

    await service.syncSession({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      messages: [
        { role: 'user', content: 'Save this transcript' },
        {
          role: 'assistant',
          content: '',
          displayParts: [confirmationPart],
        },
      ],
    });

    expect(db.values).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: '',
          displayParts: [confirmationPart],
        }),
      ]),
    );

    const createdAt = new Date('2026-07-29T20:00:00.000Z');
    queueResult([{ id: 'conv_1' }]);
    queueResult([
      {
        id: 'msg-confirmation',
        role: 'assistant',
        content: '',
        displayParts: [
          {
            ...confirmationPart,
            preview: {
              ...confirmationPart.preview,
              arbitrarySecret: 'must not survive load',
            },
            confirmationResult: {
              content: 'must not survive load',
            },
          },
        ],
        createdAt,
      },
    ]);

    await expect(service.getSessionMessages('conv_1', 'user-1', 'org-1')).resolves.toEqual([
      {
        id: 'msg-confirmation',
        role: 'assistant',
        content: '',
        displayParts: [confirmationPart],
        createdAt: createdAt.toISOString(),
      },
    ]);
  });

  it('persists pending schedule preview confirmation metadata', async () => {
    queueResult([]);
    queueResult([{ id: 'conv_1' }]);

    const confirmationPart = {
      type: 'assistant_confirmation' as const,
      pendingId: 'pending-sched-1',
      artifactType: 'schedule_preview' as const,
      toolName: 'prepareCreateSchedule',
      preview: {
        action: 'create' as const,
        title: 'Follow-up reminder',
        requiresConfirmation: true,
      },
      confirmationState: 'pending' as const,
    };

    await service.syncSession({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      messages: [
        {
          role: 'assistant',
          content: 'Review this routine.',
          displayParts: [confirmationPart],
        },
      ],
    });

    expect(db.values).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          displayParts: [confirmationPart],
        }),
      ]),
    );
  });

  it('persists and reloads a pending Linear connector write preview', async () => {
    queueResult([]);
    queueResult([{ id: 'conv_1' }]);

    const confirmationPart = {
      type: 'assistant_confirmation' as const,
      pendingId: 'pending-linear-1',
      artifactType: 'connector_action_preview' as const,
      toolName: 'prepare_linear_create_issue',
      preview: {
        title: 'Create a Linear issue',
        providerType: 'linear',
        requiresConfirmation: true,
      },
      confirmationState: 'pending' as const,
    };

    await service.syncSession({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      messages: [
        { role: 'user', content: 'File this in Linear' },
        { role: 'assistant', content: 'Review this issue.', displayParts: [confirmationPart] },
      ],
    });

    expect(db.values).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', displayParts: [confirmationPart] }),
      ]),
    );

    const createdAt = new Date('2026-10-29T12:00:00.000Z');
    queueResult([{ id: 'conv_1' }]);
    queueResult([
      {
        id: 'msg-linear',
        role: 'assistant',
        content: 'Review this issue.',
        displayParts: [confirmationPart],
        createdAt,
      },
    ]);

    await expect(service.getSessionMessages('conv_1', 'user-1', 'org-1')).resolves.toEqual([
      {
        id: 'msg-linear',
        role: 'assistant',
        content: 'Review this issue.',
        displayParts: [confirmationPart],
        createdAt: createdAt.toISOString(),
      },
    ]);
  });

  it('stores and reloads receipt metadata separately from plain assistant content', async () => {
    queueResult([{ id: 'conv_1' }]);
    queueResult([{ id: 'conv_1' }]);
    const receiptPart = {
      type: 'assistant_confirmation_receipt' as const,
      pendingId: 'pending-brain-1',
      state: 'succeeded' as const,
      retryable: false,
    };

    await service.syncSession({
      sessionId: 'conv_1',
      userId: 'user-1',
      organizationId: 'org-1',
      messages: [
        { role: 'user', content: 'Save this transcript' },
        {
          role: 'assistant',
          content: 'Saved to company brain: Planning transcript.',
          displayParts: [receiptPart],
        },
      ],
    });

    expect(db.set).toHaveBeenCalledWith(
      expect.objectContaining({
        preview: 'Saved to company brain: Planning transcript.',
      }),
    );
    expect(db.values).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: 'Saved to company brain: Planning transcript.',
          displayParts: [receiptPart],
        }),
      ]),
    );

    const createdAt = new Date('2026-07-30T08:00:00.000Z');
    queueResult([{ id: 'conv_1' }]);
    queueResult([
      {
        id: 'msg-receipt',
        role: 'assistant',
        content: 'Saved to company brain: Planning transcript.',
        displayParts: [
          {
            ...receiptPart,
            message: 'must not survive sanitization',
            arbitrary: { secret: true },
          },
        ],
        createdAt,
      },
    ]);

    await expect(service.getSessionMessages('conv_1', 'user-1', 'org-1')).resolves.toEqual([
      {
        id: 'msg-receipt',
        role: 'assistant',
        content: 'Saved to company brain: Planning transcript.',
        displayParts: [receiptPart],
        createdAt: createdAt.toISOString(),
      },
    ]);
  });

  it('builds resumed model history from plain content only', () => {
    expect(
      buildHomeChatResumeHistory([
        {
          id: 'msg-receipt',
          role: 'assistant',
          content: 'Saved to company brain: Planning transcript.',
          displayParts: [
            {
              type: 'assistant_confirmation_receipt',
              pendingId: 'pending-brain-1',
              state: 'succeeded',
              retryable: false,
            },
          ],
          createdAt: '2026-07-30T08:00:00.000Z',
        },
      ]),
    ).toEqual([
      {
        role: 'assistant',
        content: 'Saved to company brain: Planning transcript.',
      },
    ]);
  });

  it('drops assistant confirmation metadata from user messages and malformed stored values', async () => {
    const createdAt = new Date('2026-07-29T20:00:00.000Z');
    queueResult([{ id: 'conv_1' }]);
    queueResult([
      {
        id: 'msg-unsafe',
        role: 'user',
        content: 'Hello',
        displayParts: [
          {
            type: 'assistant_confirmation',
            pendingId: '../other-user',
            artifactType: 'unknown_preview',
            toolName: 'bad tool',
            preview: { content: 'secret' },
            confirmationState: 'pending',
          },
          null,
        ],
        createdAt,
      },
    ]);

    await expect(service.getSessionMessages('conv_1', 'user-1', 'org-1')).resolves.toEqual([
      {
        id: 'msg-unsafe',
        role: 'user',
        content: 'Hello',
        createdAt: createdAt.toISOString(),
      },
    ]);
  });
  describe('generated_artifact display parts', () => {
    const artifactPart = {
      type: 'generated_artifact' as const,
      artifactId: 'art_owned1',
      kind: 'pdf' as const,
      title: 'Q3 one-pager',
      version: 2,
      mimeType: 'application/pdf',
    };

    it('keeps parts for artifacts the user owns and drops the rest on sync', async () => {
      // First where(): the artifact ownership lookup.
      db.where.mockImplementationOnce(async () => [{ id: 'art_owned1' }]);
      queueResult([]);
      queueResult([{ id: 'conv_1' }]);

      await service.syncSession({
        sessionId: 'conv_1',
        userId: 'user-1',
        organizationId: 'org-1',
        messages: [
          { role: 'user', content: 'Make me a PDF' },
          {
            role: 'assistant',
            content: 'Here is your one-pager.',
            displayParts: [
              { ...artifactPart, title: `  ${'x'.repeat(200)}  ` },
              { ...artifactPart, artifactId: 'art_someoneelse' },
              { ...artifactPart, artifactId: 'doc_owned1' },
              { ...artifactPart, kind: 'pptx' },
              { ...artifactPart, mimeType: 'not a mime' },
              { ...artifactPart, version: 0 },
            ] as never,
          },
        ],
      });

      expect(db.values).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            displayParts: [{ ...artifactPart, title: 'x'.repeat(120) }],
          }),
        ]),
      );
    });

    it('drops generated_artifact parts on user messages', async () => {
      db.where.mockImplementationOnce(async () => [{ id: 'art_owned1' }]);
      queueResult([]);
      queueResult([{ id: 'conv_1' }]);

      await service.syncSession({
        sessionId: 'conv_1',
        userId: 'user-1',
        organizationId: 'org-1',
        messages: [{ role: 'user', content: 'Hi', displayParts: [artifactPart] }],
      });

      expect(db.values).toHaveBeenCalledWith([
        expect.objectContaining({ role: 'user', displayParts: undefined }),
      ]);
    });

    it('stores server-written artifact parts on the assistant message', async () => {
      queueResult([]);
      queueResult([{ id: 'conv_1' }]);

      await service.appendTurn({
        sessionId: 'conv_1',
        userId: 'user-1',
        organizationId: 'org-1',
        userContent: 'Make me a PDF',
        assistantContent: '',
        assistantDisplayParts: [artifactPart],
      });

      expect(db.values).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'assistant', content: '', displayParts: [artifactPart] }),
      );
    });

    it('returns artifact parts in session history', async () => {
      const createdAt = new Date('2026-10-12T10:00:00.000Z');
      queueResult([{ id: 'conv_1' }]);
      queueResult([
        {
          id: 'msg-1',
          role: 'assistant',
          content: 'Here is your one-pager.',
          displayParts: [artifactPart],
          createdAt,
        },
      ]);

      await expect(service.getSessionMessages('conv_1', 'user-1', 'org-1')).resolves.toEqual([
        {
          id: 'msg-1',
          role: 'assistant',
          content: 'Here is your one-pager.',
          displayParts: [artifactPart],
          createdAt: createdAt.toISOString(),
        },
      ]);
    });
  });
});
