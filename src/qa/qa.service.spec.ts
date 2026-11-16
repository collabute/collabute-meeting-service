import { QaService } from './qa.service';
import type { ChatStreamEvent } from '../chat/chat.types';

jest.mock('../chat/chat.service', () => ({ ChatService: class {} }));

describe('QaService.streamAnswer', () => {
  const insertedValues: unknown[] = [];
  const storedHistory = [
    { role: 'assistant', content: 'Here is the onboarding doc…' },
    { role: 'user', content: 'Write the onboarding doc we discussed' },
  ];

  const makeDrizzle = () => ({
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: async () => [...storedHistory] }),
          }),
        }),
      }),
      insert: () => ({
        values: async (value: unknown) => {
          insertedValues.push(value);
        },
      }),
    },
  });

  const run = async (events: ChatStreamEvent[]) => {
    insertedValues.length = 0;
    const streamChat = jest.fn(async function* () {
      yield* events;
    });
    const service = new QaService(
      {} as never,
      {} as never,
      makeDrizzle() as never,
      {} as never,
      {} as never,
      { streamChat } as never,
    );
    const out: ChatStreamEvent[] = [];
    for await (const event of service.streamAnswer(
      'meeting_1',
      'user_1',
      { question: 'give me the whole thing as a PDF' },
      'org_1',
      'a@b.co',
    )) {
      out.push(event);
    }
    return { out, streamChat };
  };

  it('runs the Home chat agent scoped to the meeting', async () => {
    const { streamChat } = await run([{ type: 'done', content: 'conv' }]);

    expect(streamChat).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'give me the whole thing as a PDF',
        meetingId: 'meeting_1',
        conversationId: 'meeting_chat_meeting_1_user_1',
        history: [
          { role: 'user', content: 'Write the onboarding doc we discussed' },
          { role: 'assistant', content: 'Here is the onboarding doc…' },
        ],
      }),
      expect.objectContaining({ userId: 'user_1', organizationId: 'org_1' }),
      undefined,
      undefined,
    );
  });

  it('forwards file progress and keeps the turn in the meeting history', async () => {
    const artifact = { toolCallId: 'call_1', status: 'generating' } as never;
    const { out } = await run([
      { type: 'conversation_id', conversationId: 'meeting_chat_meeting_1_user_1' },
      { type: 'tool_call', toolCall: { id: 'call_1', name: 'createArtifact', arguments: {} } },
      { type: 'artifact', artifact },
      { type: 'chunk', content: 'Your PDF is ready.' },
      { type: 'done', content: 'meeting_chat_meeting_1_user_1' },
    ]);

    expect(out.map((event) => event.type)).toEqual(['tool_call', 'artifact', 'chunk', 'done']);
    expect(out[1]).toEqual({ type: 'artifact', artifact });
    expect(insertedValues).toEqual([
      expect.objectContaining({ role: 'user', content: 'give me the whole thing as a PDF' }),
      expect.objectContaining({ role: 'assistant', content: 'Your PDF is ready.' }),
    ]);
  });
});
