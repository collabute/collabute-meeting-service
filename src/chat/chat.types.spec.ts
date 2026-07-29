import { AgentStreamRequestSchema, CHAT_MESSAGE_MAX_LENGTH, ChatMessageSchema } from './chat.types';

describe('ChatMessageSchema', () => {
  it('preserves mentioned integrations in provider context', () => {
    const result = ChatMessageSchema.safeParse({
      message: 'Compare PostHog and calendar data',
      providerContext: {
        mentionedIntegrations: ['posthog', 'google_calendar', 'outlook_calendar'],
        posthog: { projectId: '305636' },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw result.error;
    }

    expect(result.data.providerContext?.mentionedIntegrations).toEqual([
      'posthog',
      'google_calendar',
      'outlook_calendar',
    ]);
    expect(result.data.providerContext?.posthog?.projectId).toBe('305636');
  });

  it('accepts the desktop prompt plus its injected response-style hint', () => {
    const desktopVisiblePrompt = 'P'.repeat(2159);
    const desktopResponseStyleHint = 'H'.repeat(775);
    const result = ChatMessageSchema.safeParse({
      message: `${desktopVisiblePrompt}\n\n${desktopResponseStyleHint}`,
    });

    expect(result.success).toBe(true);
  });

  it('still rejects chat payloads above the bounded message limit', () => {
    const result = ChatMessageSchema.safeParse({
      message: 'P'.repeat(CHAT_MESSAGE_MAX_LENGTH + 1),
    });

    expect(result.success).toBe(false);
  });
});

describe('AgentStreamRequestSchema', () => {
  it('accepts iMessage source and channel metadata for agent streams', () => {
    const result = AgentStreamRequestSchema.safeParse({
      message: 'Can you prep me for my next meeting?',
      source: 'imessage',
      channelContext: {
        platformUserId: 'imessage-user-1',
        messageId: 'msg-1',
        timezone: 'America/New_York',
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw result.error;
    }

    expect(result.data.source).toBe('imessage');
    expect(result.data.history).toEqual([]);
    expect(result.data.channelContext?.platformUserId).toBe('imessage-user-1');
  });

  it('rejects unknown agent stream sources', () => {
    const result = AgentStreamRequestSchema.safeParse({
      message: 'hello',
      source: 'sms',
    });

    expect(result.success).toBe(false);
  });
});
