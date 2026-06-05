import { ChatMessageSchema } from './chat.types';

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
});
