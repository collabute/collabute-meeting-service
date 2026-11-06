import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import type { RequestUser } from '../common';
import type { ChatController as ChatControllerType } from './chat.controller';

jest.mock('./chat.service', () => ({
  ChatService: class {},
}));

jest.mock('./evals/eval-failure.service', () => ({
  EvalFailureService: class {},
}));

const { ChatController } = require('./chat.controller') as {
  ChatController: typeof ChatControllerType;
};

describe('ChatController home chat history', () => {
  const user: RequestUser = {
    id: 'user-1',
    organizationId: 'org-1',
    email: 'member@example.com',
    role: 'member',
    permissions: [],
  };

  let chatService: {
    listHomeChatSessions: jest.Mock;
    loadHomeChatSessionForResume: jest.Mock;
    syncHomeChatSession: jest.Mock;
    deleteHomeChatSession: jest.Mock;
    listMeetingChats: jest.Mock;
    renameHomeChatSession: jest.Mock;
    deleteMeetingChat: jest.Mock;
    streamChat: jest.Mock;
  };
  let controller: ChatControllerType;
  let chatArtifacts: { getContent: jest.Mock; getVersions: jest.Mock };

  beforeEach(() => {
    chatService = {
      listHomeChatSessions: jest.fn().mockResolvedValue([
        {
          id: 'conv_1',
          title: 'Latest chat',
          preview: 'Preview',
          updatedAt: '2026-05-29T12:00:00.000Z',
        },
      ]),
      loadHomeChatSessionForResume: jest.fn().mockResolvedValue({
        sessionId: 'conv_1',
        messages: [
          {
            id: 'msg-1',
            role: 'user',
            content: 'Hello',
            createdAt: '2026-05-29T12:00:00.000Z',
          },
        ],
      }),
      syncHomeChatSession: jest.fn().mockResolvedValue(undefined),
      deleteHomeChatSession: jest.fn().mockResolvedValue(undefined),
      listMeetingChats: jest.fn().mockResolvedValue([]),
      renameHomeChatSession: jest.fn().mockResolvedValue(undefined),
      deleteMeetingChat: jest.fn().mockResolvedValue(undefined),
      streamChat: jest.fn(),
    };

    chatArtifacts = {
      getContent: jest.fn().mockResolvedValue({
        artifact: { artifactId: 'art_abc', kind: 'html' },
        source: '<html></html>',
        fileUrl: 'https://s3.example/file.html',
      }),
      getVersions: jest.fn().mockResolvedValue([{ artifactId: 'art_abc', version: 1 }]),
    };

    controller = new ChatController(
      chatService as never,
      {} as never,
      {} as never,
      chatArtifacts as never,
      {} as never,
    );
  });

  it('lists recent home chat sessions for the current user', async () => {
    const result = await controller.listHomeChatSessions(user);

    expect(chatService.listHomeChatSessions).toHaveBeenCalledWith('user-1', 'org-1');
    expect(chatService.listMeetingChats).toHaveBeenCalledWith('user-1', 'org-1');
    expect(result.sessions).toHaveLength(1);
    expect(result.meetingChats).toEqual([]);
  });

  it('loads home chat session messages and resumes server-side history', async () => {
    const result = await controller.getHomeChatSessionMessages(user, 'conv_1');

    expect(chatService.loadHomeChatSessionForResume).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
    );
    expect(result.sessionId).toBe('conv_1');
    expect(result.messages).toHaveLength(1);
  });

  it('renames a home chat session with a trimmed title', async () => {
    await expect(
      controller.renameHomeChatSession(user, 'conv_1', { title: '  Launch plan  ' }),
    ).resolves.toEqual({ ok: true });

    expect(chatService.renameHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      'Launch plan',
    );
  });

  it('rejects an empty chat title', async () => {
    await expect(
      controller.renameHomeChatSession(user, 'conv_1', { title: '   ' }),
    ).rejects.toThrow();
    expect(chatService.renameHomeChatSession).not.toHaveBeenCalled();
  });

  it('deletes the current user\'s meeting chat', async () => {
    await expect(controller.deleteMeetingChat(user, 'meeting-1')).resolves.toEqual({ ok: true });

    expect(chatService.deleteMeetingChat).toHaveBeenCalledWith('meeting-1', 'user-1', 'org-1');
  });

  it('deletes a home chat session for the current user', async () => {
    await expect(controller.deleteHomeChatSession(user, 'conv_1')).resolves.toEqual({ ok: true });

    expect(chatService.deleteHomeChatSession).toHaveBeenCalledWith('conv_1', 'user-1', 'org-1');
  });

  it('syncs a finished home chat session for the current user', async () => {
    const result = await controller.syncHomeChatSession(user, 'conv_1', {
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith('conv_1', 'user-1', 'org-1', [
      { role: 'user', content: 'Hello' },
    ]);
    expect(result).toEqual({ ok: true });
  });

  it('syncs pending schedule preview confirmation metadata', async () => {
    const messages = [
      {
        role: 'assistant' as const,
        content: 'Review this routine.',
        displayParts: [
          {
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
          },
        ],
      },
    ];

    await controller.syncHomeChatSession(user, 'conv_1', { messages });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      messages,
    );
  });

  it('syncs pasted-text display metadata separately from user content', async () => {
    const messages = [
      {
        role: 'user' as const,
        content: 'Attach this to my memory',
        displayParts: [
          { type: 'pasted_text' as const, label: 'Meeting transcript', text: 'Exact transcript' },
        ],
      },
    ];

    await controller.syncHomeChatSession(user, 'conv_1', { messages });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      messages,
    );
  });

  it('syncs documents the user attached to their message', async () => {
    const messages = [
      {
        role: 'user' as const,
        content: 'Save this to my context',
        displayParts: [
          {
            type: 'attached_document' as const,
            documentId: 'doc_0123456789abcdef0123456789abcdef',
            name: 'full_context.pdf',
          },
        ],
      },
    ];

    await controller.syncHomeChatSession(user, 'conv_1', { messages });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      messages,
    );
  });

  it('syncs only minimal pending assistant confirmation metadata', async () => {
    const messages = [
      {
        role: 'assistant' as const,
        content: 'Review this company-brain import.',
        displayParts: [
          {
            type: 'assistant_confirmation' as const,
            pendingId: 'pending-brain-1',
            artifactType: 'company_brain_preview' as const,
            toolName: 'prepareCompanyBrainIngestion',
            preview: {
              action: 'ingest' as const,
              title: 'Planning transcript',
              requiresConfirmation: true,
            },
            confirmationState: 'pending' as const,
          },
        ],
      },
    ];

    await controller.syncHomeChatSession(user, 'conv_1', { messages });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      messages,
    );
  });

  it('syncs minimal assistant confirmation receipt metadata separately from content', async () => {
    const messages = [
      {
        role: 'assistant' as const,
        content: 'Saved to company brain: Planning transcript.',
        displayParts: [
          {
            type: 'assistant_confirmation_receipt' as const,
            pendingId: 'pending-brain-1',
            state: 'succeeded' as const,
            retryable: false,
          },
        ],
      },
    ];

    await controller.syncHomeChatSession(user, 'conv_1', { messages });

    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      messages,
    );
  });

  it('rejects arbitrary tool results and role-mismatched confirmation metadata', async () => {
    await expect(
      controller.syncHomeChatSession(user, 'conv_1', {
        messages: [
          {
            role: 'assistant',
            content: 'Review',
            displayParts: [
              {
                type: 'assistant_confirmation',
                pendingId: 'pending-brain-1',
                artifactType: 'company_brain_preview',
                toolName: 'prepareCompanyBrainIngestion',
                preview: { title: 'Transcript', content: 'secret pasted content' },
                confirmationState: 'pending',
                confirmationResult: { source: { content: 'secret pasted content' } },
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow();

    await expect(
      controller.syncHomeChatSession(user, 'conv_1', {
        messages: [
          {
            role: 'user',
            content: 'Fake assistant state',
            displayParts: [
              {
                type: 'assistant_confirmation',
                pendingId: 'pending-brain-1',
                artifactType: 'company_brain_preview',
                toolName: 'prepareCompanyBrainIngestion',
                preview: {},
                confirmationState: 'pending',
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow('User display parts must be pasted text or attached documents');

    await expect(
      controller.syncHomeChatSession(user, 'conv_1', {
        messages: [
          {
            role: 'user',
            content: 'Fake receipt state',
            displayParts: [
              {
                type: 'assistant_confirmation_receipt',
                pendingId: 'pending-brain-1',
                state: 'succeeded',
                retryable: false,
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow('User display parts must be pasted text or attached documents');
  });

  it('aborts the provider stream without writing an error after the client disconnects', async () => {
    let forwardedSignal: AbortSignal | undefined;
    chatService.streamChat.mockImplementation(
      (_input: unknown, _context: unknown, _replay: unknown, signal: AbortSignal) => {
        forwardedSignal = signal;
        return (async function* () {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          if (!signal.aborted) {
            yield { type: 'done' as const };
          }
        })();
      },
    );

    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      socket: { setNoDelay: jest.fn() },
      write: jest.fn(),
      end: jest.fn(),
    }) as unknown as Response;

    const request = controller.streamChat(user, { message: 'Hello' }, response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    (response as Response & { destroyed: boolean }).destroyed = true;
    response.emit('close');
    await request;

    expect(forwardedSignal?.aborted).toBe(true);
    expect(response.write).not.toHaveBeenCalled();
  });

  it('writes only one terminal SSE error when the model stream times out', async () => {
    chatService.streamChat.mockReturnValue(
      (async function* () {
        yield {
          type: 'error' as const,
          error: 'The connection to the AI service was interrupted. Please try again.',
        };
        yield { type: 'error' as const, error: 'duplicate' };
      })(),
    );
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      socket: { setNoDelay: jest.fn() },
      write: jest.fn(),
      end: jest.fn(function (this: { writableEnded: boolean }) {
        this.writableEnded = true;
      }),
    }) as unknown as Response;

    await controller.streamChat(user, { message: 'Hello' }, response);

    expect(response.write).toHaveBeenCalledTimes(1);
    expect(response.write).toHaveBeenCalledWith(
      expect.stringContaining(
        '"error":"The connection to the AI service was interrupted. Please try again."',
      ),
    );
  });

  it('writes follow-up suggestions before the terminal SSE event', async () => {
    chatService.streamChat.mockReturnValue(
      (async function* () {
        yield {
          type: 'follow_up_suggestions' as const,
          suggestions: ['Draft a ticket', 'Check the deployment'],
        };
        yield { type: 'done' as const, content: 'conv_1' };
      })(),
    );
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      socket: { setNoDelay: jest.fn() },
      write: jest.fn(),
      end: jest.fn(function (this: { writableEnded: boolean }) {
        this.writableEnded = true;
      }),
    }) as unknown as Response;

    await controller.streamChat(user, { message: 'Summarize the release' }, response);

    const writes = (response.write as jest.Mock).mock.calls.map(([value]) => String(value));
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain('"type":"follow_up_suggestions"');
    expect(writes[1]).toContain('"type":"done"');
  });
  it('accepts generated file display parts on assistant messages only', async () => {
    const artifactPart = {
      type: 'generated_artifact',
      artifactId: 'art_abc123',
      kind: 'pdf',
      title: 'Q3 one-pager',
      version: 1,
      mimeType: 'application/pdf',
    };

    await controller.syncHomeChatSession(user, 'conv_1', {
      messages: [
        { role: 'user', content: 'Make a PDF' },
        { role: 'assistant', content: 'Done.', displayParts: [artifactPart] },
      ],
    });
    expect(chatService.syncHomeChatSession).toHaveBeenCalledWith(
      'conv_1',
      'user-1',
      'org-1',
      expect.arrayContaining([expect.objectContaining({ displayParts: [artifactPart] })]),
    );

    await expect(
      controller.syncHomeChatSession(user, 'conv_1', {
        messages: [{ role: 'user', content: 'Make a PDF', displayParts: [artifactPart] }],
      }),
    ).rejects.toThrow('User display parts must be pasted text or attached documents');

    await expect(
      controller.syncHomeChatSession(user, 'conv_1', {
        messages: [
          {
            role: 'assistant',
            content: 'Done.',
            displayParts: [{ ...artifactPart, kind: 'pptx' }],
          },
        ],
      }),
    ).rejects.toThrow();
  });

  it('reads artifacts for the current user and organization', async () => {
    await controller.getArtifact(user, 'art_abc');
    expect(chatArtifacts.getContent).toHaveBeenCalledWith('art_abc', {
      userId: 'user-1',
      organizationId: 'org-1',
    });

    await controller.getArtifactVersions(user, 'art_abc');
    expect(chatArtifacts.getVersions).toHaveBeenCalledWith('art_abc', {
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  describe('POST /chat/confirm-action', () => {
    const confirmAction = jest.fn().mockResolvedValue({ ok: true });
    beforeEach(() => {
      confirmAction.mockClear();
      (chatService as unknown as { confirmAction: jest.Mock }).confirmAction = confirmAction;
    });

    it.each([
      ['true when the desktop says the Letter was shown', { letterShown: true }, true],
      ['false when it says it was not', { letterShown: false }, false],
      ['false when an older desktop leaves it out', {}, false],
    ])('passes letterShown %s', async (_case, extra, letterShown) => {
      await controller.confirmAction(user, { pendingId: 'pa_1', confirmed: true, ...extra });
      expect(confirmAction).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', organizationId: 'org-1' }),
        'pa_1',
        true,
        undefined,
        letterShown,
      );
    });

    it('still accepts fields it does not know', async () => {
      await controller.confirmAction(user, { pendingId: 'pa_1', confirmed: true, extra: 1 });
      expect(confirmAction).toHaveBeenCalledTimes(1);
    });
  });
});
