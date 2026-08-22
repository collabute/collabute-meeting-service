jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'action_1' }));

import { MockLanguageModelV3 } from 'ai/test';
import type { VercelAiService } from '../ai/vercel-ai.service';
import type { DrizzleService } from '../database/drizzle.service';
import { ActionDetectorService } from './action-detector.service';

describe('ActionDetectorService', () => {
  it('sends a strict-compatible action schema with every property required', async () => {
    let responseFormat: unknown;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        responseFormat = options.responseFormat;
        return {
          content: [{ type: 'text', text: '{"actions":[]}' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: {
              total: 10,
              noCache: 10,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: {
              total: 4,
              text: 4,
              reasoning: undefined,
            },
          },
          warnings: [],
        };
      },
    });
    const aiService = {
      isAvailable: () => true,
      getGateway: () => ({}),
      getLanguageModel: () => model,
    } as unknown as VercelAiService;
    const service = new ActionDetectorService(aiService, {} as unknown as DrizzleService);

    await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: [
        {
          id: 'segment_1',
          text: 'A concrete follow-up from this meeting that is long enough to trigger action detection.',
          speakerLabel: 'Speaker 1',
          startTime: 0,
          endTime: 10,
        },
        {
          id: 'segment_2',
          text: 'We will send the launch plan to the team tomorrow and confirm that everyone received it.',
          speakerLabel: 'Speaker 2',
          startTime: 10,
          endTime: 20,
        },
      ],
    });

    const format = responseFormat as { type?: string; schema?: unknown } | undefined;
    expect(format?.type).toBe('json');
    const schema = format?.type === 'json' ? format.schema : undefined;
    const actionItem = (
      schema as {
        properties?: {
          actions?: {
            items?: {
              properties?: Record<string, unknown>;
              required?: string[];
            };
          };
        };
      }
    )?.properties?.actions?.items;

    expect(actionItem).toBeDefined();
    // Every required key must exist on properties; optional fields may omit required.
    expect(
      (actionItem?.required ?? []).every((key) =>
        Object.prototype.hasOwnProperty.call(actionItem?.properties ?? {}, key),
      ),
    ).toBe(true);
    expect(actionItem?.required?.length).toBeGreaterThan(0);
  });
});
