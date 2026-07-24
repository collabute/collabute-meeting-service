import { ConfigService } from '@nestjs/config';
import { PostHog } from 'posthog-node';
import { PosthogAnalyticsService } from './posthog-analytics.service';

const mockCapture = jest.fn();

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'trace_generated',
}));

jest.mock('posthog-node', () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    capture: mockCapture,
    flush: jest.fn(),
    shutdown: jest.fn(),
  })),
}));

describe('PosthogAnalyticsService AI traces', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('emits a native PostHog trace with input and final output state', () => {
    const service = new PosthogAnalyticsService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'POSTHOG_PROJECT_API_KEY') return 'phc_test';
        return fallback;
      }),
    } as unknown as ConfigService);
    const trace = service.createTrace({
      name: 'homepage-chat',
      userId: 'user_1',
      sessionId: 'conv_1',
      input: { message: 'Prioritize the backlog' },
      metadata: { organizationId: 'org_1' },
    });

    trace?.update({ output: { response: 'Start with COL-419.' } });
    trace?.end();

    expect(PostHog).toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: '$ai_trace',
        distinctId: 'user_1',
        properties: expect.objectContaining({
          $ai_trace_id: 'conv_1',
          $ai_span_name: 'homepage-chat',
          $ai_input_state: { message: 'Prioritize the backlog' },
          $ai_output_state: { response: 'Start with COL-419.' },
          $ai_is_error: false,
        }),
      }),
    );
  });
});
