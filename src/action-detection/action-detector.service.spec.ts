jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'action_1' }));

import { MockLanguageModelV3 } from 'ai/test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { VercelAiService } from '../ai/vercel-ai.service';
import type { DrizzleService } from '../database/drizzle.service';
import { meetings } from '../database/schema/meetings';
import { isReplaceableAction } from './action-dedupe';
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


interface ExistingRow {
  id: string;
  intent: string;
  kind: string;
  status: string;
  spanQuote: string;
  spanSegmentId: string | null;
  proposal: { title: string };
  result: unknown;
  executedAt: Date | null;
  overviewRef: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const WRITTEN_AT = new Date('2026-11-27T10:00:00.000Z');
const TOUCHED_AT = new Date('2026-11-27T10:05:00.000Z');

function existingRow(overrides: Partial<ExistingRow> & { id: string; title: string }): ExistingRow {
  const { title, ...rest } = overrides;
  return {
    intent: 'COMMITMENT',
    kind: 'CREATE_TASK',
    status: 'PENDING',
    spanQuote: '',
    spanSegmentId: null,
    result: null,
    executedAt: null,
    overviewRef: 'commitment',
    createdAt: WRITTEN_AT,
    updatedAt: WRITTEN_AT,
    ...rest,
    proposal: { title },
  };
}

function detectedItem(overrides: Record<string, unknown>) {
  return {
    intent: 'COMMITMENT',
    kind: 'CREATE_TASK',
    routing: 'DIRECT',
    confidence: 0.9,
    quote: '',
    sourceSpeakerLabel: null,
    title: '',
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
    ...overrides,
  };
}

/**
 * A model that returns these actions and remembers the prompt it was sent.
 * onGenerate runs while the model "thinks", after the pass read the rows.
 */
function modelReturning(actions: unknown[], onGenerate?: () => void) {
  const calls: { prompt: string }[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      calls.push({ prompt: JSON.stringify(options.prompt) });
      onGenerate?.();
      return {
        content: [{ type: 'text', text: JSON.stringify({ actions }) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 50, text: 50, reasoning: undefined },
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
  return { aiService, calls };
}

/**
 * An in-memory stand-in for the meeting's detected-action rows: answers the
 * existing-rows read (a snapshot), the meeting lock, the final pass's delete
 * and the insert. The delete applies its WHERE to the rows as they are at
 * delete time: the ids it names, still replaceable.
 */
function fakeDb(
  existing: ExistingRow[],
  options: { meetingStatus?: string; beforeDelete?: () => void } = {},
) {
  const dialect = new PgDialect();
  const inserted: Array<Record<string, unknown>> = [];
  const deletedIds: string[] = [];
  const deleteSql: string[] = [];
  const lock = jest
    .fn()
    .mockResolvedValue([{ id: 'meeting_1', status: options.meetingStatus ?? 'IN_PROGRESS' }]);
  const select = jest.fn(() => ({
    from: jest.fn((table: unknown) => ({
      where: jest.fn(() =>
        Object.assign(
          Promise.resolve(table === meetings ? [] : existing.map((row) => ({ ...row }))),
          { limit: jest.fn(() => ({ for: lock })) },
        ),
      ),
    })),
  }));
  const del = jest.fn(() => ({
    where: (condition: SQL) => ({
      returning: async () => {
        options.beforeDelete?.();
        const query = dialect.sqlToQuery(condition);
        deleteSql.push(query.sql);
        const params = new Set(query.params);
        const hit = existing.filter((row) => params.has(row.id) && isReplaceableAction(row));
        deletedIds.push(...hit.map((row) => row.id));
        return hit.map((row) => ({ id: row.id }));
      },
    }),
  }));
  const insert = jest.fn(() => ({
    values: (values: Array<Record<string, unknown>>) => {
      inserted.push(...values);
      return {
        returning: async () =>
          values.map((row) => ({
            suggestionId: null,
            result: null,
            executedAt: null,
            createdAt: new Date('2026-11-27T00:00:00.000Z'),
            updatedAt: new Date('2026-11-27T00:00:00.000Z'),
            ...row,
          })),
      };
    },
  }));
  const tx = { select, insert, delete: del };
  const transaction = jest.fn(async (operation: (t: typeof tx) => Promise<unknown>) =>
    operation(tx),
  );
  const drizzle = { db: { select, transaction } } as unknown as DrizzleService;
  return { drizzle, inserted, deletedIds, deleteSql, lock, insert, transaction };
}

const LONG_SEGMENTS = [
  {
    id: 'segment_1',
    text: 'I will send the transcript and the regional model details after this call.',
    speakerLabel: 'Speaker 1',
    startTime: 0,
    endTime: 10,
  },
  {
    id: 'segment_2',
    text: 'Okay, and I will tell Priya about the new pricing tiers before Friday.',
    speakerLabel: 'Speaker 2',
    startTime: 10,
    endTime: 20,
  },
  {
    id: 'segment_3',
    text: 'We are going with the regional model for the launch, that is final.',
    speakerLabel: 'Speaker 1',
    startTime: 20,
    endTime: 30,
  },
];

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
    const service = new ActionDetectorService(aiService, fakeDb([]).drizzle);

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
    const db = fakeDb([]);
    const { lock, insert, transaction } = db;
    const drizzle = db.drizzle;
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
    const [persistedAction] = db.inserted as unknown as Array<{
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

  it('persists only the unique new item when a batch repeats itself and existing rows', async () => {
    const { aiService, calls } = modelReturning([
      // Same task as the existing row, punctuation aside.
      detectedItem({
        quote: 'I will send the transcript and the regional model details',
        title: 'Send transcript & regional model details!',
      }),
      // The same again inside the batch, different quote.
      detectedItem({
        quote: 'the regional model details after this call',
        title: 'send transcript and regional model details',
      }),
      // A different intent whose quote is inside the existing row's quote.
      detectedItem({
        intent: 'REFERENCE',
        kind: 'SAVE_NOTE',
        quote: 'the regional model details',
        title: 'Regional model details',
      }),
      // The one new item.
      detectedItem({
        intent: 'FOLLOW_UP',
        kind: 'SEND_MESSAGE',
        quote: 'I will tell Priya about the new pricing tiers',
        title: 'Tell Priya about pricing tiers',
      }),
      // Same follow-up anchored on the same segment, reworded a little.
      detectedItem({
        intent: 'FOLLOW_UP',
        kind: 'SEND_MESSAGE',
        quote: 'tell Priya about the new pricing tiers before Friday',
        title: 'Tell Priya about the pricing tiers',
      }),
      // Too soft for a transcript pass.
      detectedItem({
        intent: 'DECISION',
        kind: 'LOG_DECISION',
        confidence: 0.6,
        quote: 'We are going with the regional model for the launch',
        title: 'Use the regional model',
      }),
    ]);
    const db = fakeDb([
      existingRow({
        id: 'live_1',
        title: 'Send transcript and regional model details',
        spanQuote: 'I will send the transcript and the regional model details after this call.',
        spanSegmentId: 'segment_1',
      }),
    ]);
    const service = new ActionDetectorService(aiService, db.drizzle);

    const actions = await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: LONG_SEGMENTS,
      fromLivePass: true,
    });

    expect(db.inserted.map((row) => (row.proposal as { title: string }).title)).toEqual([
      'Tell Priya about pricing tiers',
    ]);
    expect(actions).toHaveLength(1);
    expect(db.deletedIds).toEqual([]);
    expect(calls[0]?.prompt).toContain('Do NOT re-emit');
    expect(calls[0]?.prompt).toContain('I will send the transcript and the regional model details');
  });

  it('final pass replaces stale PENDING rows and keeps rows the user acted on', async () => {
    const { aiService, calls } = modelReturning([
      // Duplicates the dismissed row: must not come back.
      detectedItem({
        quote: 'I will send the transcript and the regional model details',
        title: 'Send transcript and regional model details',
      }),
      // Redetected from the stale live row, which is deleted first.
      detectedItem({
        intent: 'FOLLOW_UP',
        kind: 'SEND_MESSAGE',
        quote: 'I will tell Priya about the new pricing tiers',
        title: 'Tell Priya about pricing tiers',
      }),
      detectedItem({
        intent: 'DECISION',
        kind: 'LOG_DECISION',
        quote: 'We are going with the regional model for the launch',
        title: 'Use the regional model for launch',
      }),
    ]);
    const db = fakeDb([
      existingRow({
        id: 'stale_1',
        intent: 'FOLLOW_UP',
        kind: 'SEND_MESSAGE',
        title: 'Tell Priya about pricing tiers',
        spanQuote: 'I will tell Priya about the new pricing tiers before Friday.',
        spanSegmentId: 'segment_2',
      }),
      existingRow({
        id: 'stale_2',
        title: 'Go ahead and see how the transcript works',
        spanQuote: 'go ahead and see how the transcript works',
      }),
      // Handed to Flow during the meeting: still PENDING, but touched.
      existingRow({
        id: 'handed_off',
        title: 'File the onboarding bug',
        spanQuote: 'I will file the onboarding bug today',
        updatedAt: TOUCHED_AT,
      }),
      // Made by the user from a selection.
      existingRow({
        id: 'selection_1',
        title: 'Check the invoice totals',
        spanQuote: 'can someone check the invoice totals',
        overviewRef: null,
      }),
      existingRow({
        id: 'dismissed_1',
        status: 'DISMISSED',
        title: 'Send transcript and regional model details',
        spanQuote: 'I will send the transcript and the regional model details after this call.',
        spanSegmentId: 'segment_1',
        updatedAt: TOUCHED_AT,
      }),
      existingRow({
        id: 'executed_1',
        intent: 'REFERENCE',
        kind: 'SAVE_NOTE',
        status: 'EXECUTED',
        title: 'Rate limit is 100 req/s',
        spanQuote: 'the cap is one hundred requests a second',
        executedAt: TOUCHED_AT,
        updatedAt: TOUCHED_AT,
      }),
    ]);
    const service = new ActionDetectorService(aiService, db.drizzle);

    const actions = await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: LONG_SEGMENTS,
      fromLivePass: false,
      processingFence: {
        meetingId: 'meeting_1',
        organizationId: 'organization_1',
        processingGeneration: 4,
      },
    });

    expect(db.lock).toHaveBeenCalledWith('update');
    expect(db.deletedIds.sort()).toEqual(['stale_1', 'stale_2']);
    expect(db.inserted.map((row) => (row.proposal as { title: string }).title)).toEqual([
      'Tell Priya about pricing tiers',
      'Use the regional model for launch',
    ]);
    expect(actions.map((action) => action.status)).toEqual(['PENDING', 'PENDING']);
    // The DELETE itself re-checks that each row is an untouched transcript row.
    expect(db.deleteSql[0]).toContain('"overview_ref" is not null');
    expect(db.deleteSql[0]).toContain(
      '"meeting_detected_actions"."updated_at" = "meeting_detected_actions"."created_at"',
    );
    // The model is told about the rows that stay, not the ones it redetects.
    const prompt = calls[0]?.prompt ?? '';
    expect(prompt).toContain('I will send the transcript and the regional model details');
    expect(prompt).toContain('I will file the onboarding bug today');
    expect(prompt).toContain('can someone check the invoice totals');
    expect(prompt).not.toContain('go ahead and see how the transcript works');
  });

  it('final pass keeps an action item handed to Flow after the pass read the rows', async () => {
    const rows = [
      existingRow({
        id: 'task_1',
        title: 'File the onboarding bug',
        spanQuote: 'I will file the onboarding bug today',
      }),
    ];
    // Handed off while the model runs: the handoff touches the row.
    const { aiService } = modelReturning(
      [detectedItem({ quote: 'I will file the onboarding bug today', title: 'File the onboarding bug' })],
      () => {
        rows[0]!.updatedAt = TOUCHED_AT;
      },
    );
    const db = fakeDb(rows);
    const service = new ActionDetectorService(aiService, db.drizzle);

    await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: LONG_SEGMENTS,
      fromLivePass: false,
    });

    expect(db.deletedIds).toEqual([]);
    expect(db.inserted).toEqual([]);
  });

  it('final pass keeps a row touched between its read and its delete', async () => {
    const rows = [
      existingRow({
        id: 'task_1',
        title: 'File the onboarding bug',
        spanQuote: 'I will file the onboarding bug today',
      }),
    ];
    const { aiService } = modelReturning([
      detectedItem({ quote: 'I will file the onboarding bug today', title: 'File the onboarding bug' }),
    ]);
    const db = fakeDb(rows, {
      beforeDelete: () => {
        rows[0]!.updatedAt = TOUCHED_AT;
      },
    });
    const service = new ActionDetectorService(aiService, db.drizzle);

    await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: LONG_SEGMENTS,
      fromLivePass: false,
    });

    expect(db.deletedIds).toEqual([]);
    // The surviving row still counts, so its redetected copy is dropped.
    expect(db.inserted).toEqual([]);
  });

  it('live pass writes nothing once the meeting stopped recording', async () => {
    const { aiService } = modelReturning([
      detectedItem({ quote: 'I will tell Priya about the new pricing tiers', title: 'Tell Priya' }),
    ]);
    const db = fakeDb([], { meetingStatus: 'TRANSCRIPT_READY' });
    const service = new ActionDetectorService(aiService, db.drizzle);

    const actions = await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: LONG_SEGMENTS,
      fromLivePass: true,
    });

    expect(db.lock).toHaveBeenCalledWith('update');
    expect(actions).toEqual([]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('does not anchor an unmatched quote to a short or empty segment', async () => {
    const { aiService } = modelReturning([
      detectedItem({ quote: 'a sentence that is nowhere in the transcript', title: 'Phantom task' }),
    ]);
    const db = fakeDb([]);
    const service = new ActionDetectorService(aiService, db.drizzle);

    await service.detectActions({
      meetingId: 'meeting_1',
      transcriptionId: 'transcription_1',
      organizationId: 'organization_1',
      fullText: 'unused',
      segments: [
        { id: 'empty', text: '', speakerLabel: null, startTime: 0, endTime: 1 },
        { id: 'short', text: 'a sentence', speakerLabel: null, startTime: 1, endTime: 2 },
        ...LONG_SEGMENTS,
      ],
      fromLivePass: true,
    });

    expect(db.inserted).toHaveLength(1);
    expect(db.inserted[0]?.spanSegmentId).toBeNull();
  });
});
