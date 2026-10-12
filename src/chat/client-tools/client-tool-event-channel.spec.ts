import type { StreamEvent } from '../../ai/vercel-ai.service';
import { ClientToolEventChannel, mergeClientToolEvents } from './client-tool-event-channel';
import type { ClientToolCallStreamEvent } from './client-tool.types';

const clientCall = (toolCallId: string): ClientToolCallStreamEvent => ({
  type: 'client_tool_call',
  clientToolCall: {
    callId: `call-${toolCallId}`,
    toolCallId,
    name: 'browserSnapshot',
    arguments: {},
    timeoutMs: 30_000,
  },
});

describe('mergeClientToolEvents', () => {
  it('sends a client call after its tool_call even when it arrives first', async () => {
    const channel = new ClientToolEventChannel();
    let releaseToolCall: () => void = () => undefined;
    const toolCallReady = new Promise<void>((resolve) => {
      releaseToolCall = resolve;
    });

    async function* source(): AsyncGenerator<StreamEvent> {
      yield { type: 'chunk', content: 'Reading the page' };
      channel.push(clientCall('tc-1'));
      await toolCallReady;
      yield { type: 'tool_call', toolCall: { id: 'tc-1', name: 'browserSnapshot', arguments: {} } };
      yield { type: 'done' };
    }

    const types: string[] = [];
    const merged = mergeClientToolEvents(source(), channel);
    setTimeout(releaseToolCall, 20);
    for await (const event of merged) {
      types.push(event.type);
    }

    expect(types).toEqual(['chunk', 'tool_call', 'client_tool_call', 'done']);
  });

  it('passes client calls through once their tool_call was seen', async () => {
    const channel = new ClientToolEventChannel();
    let releaseDone: () => void = () => undefined;
    const doneReady = new Promise<void>((resolve) => {
      releaseDone = resolve;
    });

    async function* source(): AsyncGenerator<StreamEvent> {
      yield { type: 'tool_call', toolCall: { id: 'tc-1', name: 'browserSnapshot', arguments: {} } };
      await doneReady;
      yield { type: 'done' };
    }

    const types: string[] = [];
    for await (const event of mergeClientToolEvents(source(), channel)) {
      types.push(event.type);
      if (event.type === 'tool_call') {
        channel.push(clientCall('tc-1'));
        setTimeout(releaseDone, 20);
      }
    }

    expect(types).toEqual(['tool_call', 'client_tool_call', 'done']);
  });
  it('holds every artifact progress event that arrives before its tool_call, in order', async () => {
    const channel = new ClientToolEventChannel();
    let releaseToolCall: () => void = () => undefined;
    const toolCallReady = new Promise<void>((resolve) => {
      releaseToolCall = resolve;
    });
    const progress = (delta?: string) => ({
      type: 'artifact' as const,
      artifact: {
        toolCallId: 'tc-art',
        kind: 'html' as const,
        title: 'Page',
        version: 1,
        status: 'generating' as const,
        ...(delta ? { delta } : {}),
      },
    });

    async function* source(): AsyncGenerator<StreamEvent> {
      channel.push(progress());
      channel.push(progress('<html>'));
      await toolCallReady;
      yield { type: 'tool_call', toolCall: { id: 'tc-art', name: 'createArtifact', arguments: {} } };
      yield { type: 'done' };
    }

    const seen: string[] = [];
    const merged = mergeClientToolEvents(source(), channel);
    setTimeout(releaseToolCall, 20);
    for await (const event of merged) {
      seen.push(event.type === 'artifact' ? `artifact:${event.artifact.delta ?? ''}` : event.type);
    }

    expect(seen).toEqual(['tool_call', 'artifact:', 'artifact:<html>', 'done']);
  });
});
