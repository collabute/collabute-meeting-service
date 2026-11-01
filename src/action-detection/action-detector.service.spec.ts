jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'action_1' }));

import { MockLanguageModelV3 } from 'ai/test';
import type { VercelAiService } from '../ai/vercel-ai.service';
import type { DrizzleService } from '../database/drizzle.service';
import { ActionDetectorService } from './action-detector.service';

const ACTION_PROPERTIES = [
  'intent',
  'kind',
  'routing',
  'confidence',
  'quote',
  'sourceSpeakerLabel',
  'title',
  'assigneeName',
  'dueDate',
  'channel',
  'recipientName',
  'runAt',
  'endTime',
  'rrule',
  'scheduleKind',
  'attendees',
  'prompt',
] as const;

const NULLABLE_ACTION_PROPERTIES = [
  'runAt',
  'endTime',
  'rrule',
  'scheduleKind',
  'attendees',
  'prompt',
] as const;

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
    expect(Object.keys(actionItem?.properties ?? {}).sort()).toEqual(
      [...ACTION_PROPERTIES].sort(),
    );
    expect([...(actionItem?.required ?? [])].sort()).toEqual(
      [...ACTION_PROPERTIES].sort(),
    );
    expect(actionItem?.required).toEqual(
      expect.arrayContaining([...NULLABLE_ACTION_PROPERTIES]),
    );
  });

  it('accepts explicit null action fields and preserves downstream nulls', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              actions: [
                {
                  intent: 'SCHEDULE',
                  kind: 'CREATE_SCHEDULE',
                  routing: 'DIRECT',
                  confidence: 0.9,
                  quote: 'We will review the launch plan together next week.',
                  sourceSpeakerLabel: null,
                  title: 'Review launch plan',
                  assigneeName: null,
                  dueDate: null,
                  channel: null,
                  recipientName: null,
                  runAt: null,
                  endTime: null,
                  rrule: null,
                  scheduleKind: null,
                  attendees: null,
                  prompt: null,
                },
              ],
            }),
          },
        ],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 50,
            text: 50,
            reasoning: undefined,
          },
        },
        warnings: [],
      }),
    });
    const aiService = {
      isAvailable: () => true,
      getGateway: () => ({}),
      getLanguageModel: () => model,
    } as unknown as VercelAiService;
    let persistedValues: unknown;
    const insertedRow = {
      id: 'action_1',
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      intent: 'SCHEDULE',
      kind: 'CREATE_SCHEDULE',
      routing: 'DIRECT',
      status: 'PENDING',
      confidence: 0.9,
      spanSegmentId: 'segment_1',
      spanStartTime: 0,
      spanEndTime: 10,
      spanQuote: 'We will review the launch plan together next week.',
      overviewRef: 'schedule',
      proposal: {
        kind: 'CREATE_SCHEDULE',
        title: 'Review launch plan',
        body: null,
        assigneeName: null,
        dueDate: null,
        channel: null,
        recipientName: null,
        providerType: null,
        runAt: null,
        endTime: null,
        rrule: null,
        scheduleKind: null,
        attendees: null,
      },
      suggestionId: null,
      fromLivePass: false,
      aiModel: 'test-model',
      createdAt: new Date('2026-09-09T00:00:00.000Z'),
    };
    const insert = jest.fn(() => ({
      values: (values: unknown) => {
        persistedValues = values;
        return { returning: async () => [insertedRow] };
      },
    }));
    const lock = jest.fn().mockResolvedValue([{ id: 'meeting_1' }]);
    const select = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(() => ({ for: lock })),
        })),
      })),
    }));
    const transaction = jest.fn(
      async (operation: (tx: { select: typeof select; insert: typeof insert }) => Promise<unknown>) =>
        operation({ select, insert }),
    );
    const drizzle = { db: { transaction } } as unknown as DrizzleService;
    const service = new ActionDetectorService(aiService, drizzle);

    const actions = await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: [
        {
          id: 'segment_1',
          text:
            'We will review the launch plan together next week. ' +
            'This is a concrete scheduled follow-up with enough transcript context for detection.',
          speakerLabel: 'Speaker 1',
          startTime: 0,
          endTime: 10,
        },
      ],
      processingFence: {
        meetingId: 'meeting_1',
        organizationId: 'organization_1',
        processingGeneration: 4,
      },
    });

    expect(lock).toHaveBeenCalledWith('update');
    expect(lock.mock.invocationCallOrder[0]!).toBeLessThan(
      insert.mock.invocationCallOrder[0]!,
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    const [persistedAction] = persistedValues as Array<{
      proposal: {
        runAt: string | null;
        endTime: string | null;
        rrule: string | null;
        scheduleKind: 'ONE_SHOT' | 'RECURRING' | null;
        attendees: string[] | null;
        body: string | null;
      };
    }>;
    expect(persistedAction.proposal).toMatchObject({
      runAt: null,
      endTime: null,
      rrule: null,
      scheduleKind: null,
      attendees: null,
      body: null,
    });
    expect(actions[0]?.proposal).toMatchObject({
      runAt: null,
      endTime: null,
      rrule: null,
      scheduleKind: null,
      attendees: null,
      body: null,
    });
  });

  it('rejects stale processing fences before inserting detected actions', async () => {
    const insert = jest.fn();
    const select = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(() => ({
            for: jest.fn().mockResolvedValue([]),
          })),
        })),
      })),
    }));
    const drizzle = {
      db: {
        transaction: jest.fn(
          async (operation: (tx: { select: typeof select; insert: typeof insert }) => Promise<unknown>) =>
            operation({ select, insert }),
        ),
      },
    } as unknown as DrizzleService;
    const service = new ActionDetectorService({} as VercelAiService, drizzle);
    const persist = (
      service as unknown as {
        persist(items: unknown[], input: unknown): Promise<unknown>;
      }
    ).persist.bind(service);

    await expect(
      persist(
        [
          {
            intent: 'COMMITMENT',
            kind: 'CREATE_TASK',
            routing: 'DIRECT',
            confidence: 0.9,
            quote: 'I will send the plan.',
            sourceSpeakerLabel: null,
            title: 'Send plan',
            assigneeName: null,
            dueDate: null,
            channel: null,
            recipientName: null,
            runAt: null,
            endTime: null,
            rrule: null,
            scheduleKind: null,
            attendees: null,
            prompt: null,
          },
        ],
        {
          meetingId: 'meeting_1',
          transcriptionId: 'transcription_1',
          organizationId: 'organization_1',
          fullText: 'I will send the plan.',
          segments: [],
          processingFence: {
            meetingId: 'meeting_1',
            organizationId: 'organization_1',
            processingGeneration: 4,
          },
        },
      ),
    ).rejects.toMatchObject({ name: 'SupersededMeetingProcessingError' });
    expect(insert).not.toHaveBeenCalled();
  });
});
