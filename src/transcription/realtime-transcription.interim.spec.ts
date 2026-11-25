import type { ConfigService } from '@nestjs/config';
import type { TranscriptStoreService } from '../transcript-store';
import { AudioClock } from './audio-clock';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import type { RealtimeTranscriptPayload } from './transcription.types';

jest.mock('@deepgram/sdk', () => ({ DeepgramClient: jest.fn() }));

/* eslint-disable @typescript-eslint/no-explicit-any */
function setup(mode?: 'MEETING_ROOM') {
  const store = {
    appendChunk: jest.fn(async () => undefined),
    nextRoomSpeakerIndex: jest.fn(async () => 0),
  } as unknown as TranscriptStoreService;
  const config = { get: () => undefined } as unknown as ConfigService;
  const service = new RealtimeTranscriptionService(
    config,
    store,
    { capture: jest.fn(), isEnabled: () => false } as never,
    { emit: jest.fn(), info: jest.fn() } as never,
  ) as any;
  const handlers = new Map<string, (data: unknown) => void>();
  const clock = new AudioClock();
  clock.append(0, 60 * 60_000, 1_000_000);
  const session = {
    meetingId: 'm1',
    generation: 0,
    source: 'microphone',
    language: 'multi',
    clock,
    lastActivityAt: 0,
    processingTail: Promise.resolve(),
    speakerIndexes: new Map<number, number>(),
    samplesSent: 0,
    liveLineId: null,
    connection: { on: (event: string, fn: (data: unknown) => void) => handlers.set(event, fn) },
  };
  if (mode) service.setMeetingMode('m1', mode);
  const sent: RealtimeTranscriptPayload[] = [];
  service.registerCallback('m1', (payload: RealtimeTranscriptPayload) => sent.push(payload));
  service.setupConnectionHandlers(session);
  const result = async (transcript: string, isFinal: boolean, speaker?: number) => {
    const words = transcript
      .split(' ')
      .filter(Boolean)
      .map((word, i) => ({ word, start: i, end: i + 0.5, speaker }));
    handlers.get('message')!({
      type: 'Results',
      is_final: isFinal,
      channel: { alternatives: [{ transcript, confidence: 0.9, words }] },
    });
    await session.processingTail;
  };
  return { sent, result, store, session, handlers };
}

describe('RealtimeTranscriptionService interim results', () => {
  it('sends interim text on one line id, and the final replaces that line', async () => {
    const { sent, result, store } = setup();
    await result('hello', false);
    await result('hello there', false);
    await result('hello there friend', true);
    await result('next', false);

    expect(sent.map((p) => [p.text, p.isFinal])).toEqual([
      ['hello', false],
      ['hello there', false],
      ['hello there friend', true],
      ['next', false],
    ]);
    expect(new Set(sent.slice(0, 3).map((p) => p.id)).size).toBe(1);
    expect(sent[3].id).not.toBe(sent[0].id);
    // Only the final is stored.
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.appendChunk).toHaveBeenCalledTimes(1);
    expect((store.appendChunk as jest.Mock).mock.calls[0][0].text).toBe('hello there friend');
  });

  it('clears an interim line when the final for it has no words', async () => {
    const { sent, result, store } = setup();
    await result('uh', false);
    await result('', true);
    await result('', true); // silence with nothing shown sends nothing

    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ id: sent[0].id, text: '', isFinal: true });
    expect(store.appendChunk).not.toHaveBeenCalled();
  });

  it('gives a room interim no new voice number, but shows a number it already has', async () => {
    const { sent, result, store } = setup('MEETING_ROOM');
    await result('first words', false, 0);
    await result('first words here', true, 0);
    await result('more', false, 0);

    expect(sent.map((p) => p.speaker)).toEqual(['room', 'them-0', 'them-0']);
    expect(store.nextRoomSpeakerIndex).toHaveBeenCalledTimes(1);
  });
});

describe('RealtimeTranscriptionService socket close', () => {
  it('clears an interim line when the socket closes before its final', async () => {
    const { sent, result, session, handlers } = setup();
    await result('cut off mid', false);
    handlers.get('close')!(undefined);
    await session.processingTail;
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ id: sent[0].id, text: '', isFinal: true });
    expect(session.liveLineId).toBeNull();
  });
});
