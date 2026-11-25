import type { ConfigService } from '@nestjs/config';
import type { RoomAudioRecorderService } from '../audio/room-audio-recorder.service';
import type { TranscriptStoreService } from '../transcript-store';
import { AudioClock } from './audio-clock';
import { RealtimeTranscriptionService } from './realtime-transcription.service';

jest.mock('@deepgram/sdk', () => ({ DeepgramClient: jest.fn() }));

/* eslint-disable @typescript-eslint/no-explicit-any */
function setup(nextIndex: () => Promise<number | null>) {
  const store = { nextRoomSpeakerIndex: jest.fn(nextIndex) } as unknown as TranscriptStoreService;
  const recorder = {
    isEnabled: () => true,
    append: jest.fn(),
    flush: jest.fn(),
  } as unknown as RoomAudioRecorderService;
  const config = { get: () => undefined } as unknown as ConfigService;
  const service = new RealtimeTranscriptionService(
    config,
    store,
    { isEnabled: () => false, captureEvent: jest.fn() } as never,
    { info: jest.fn(), error: jest.fn() } as never,
    undefined,
    recorder,
  ) as any;
  return { service, store, recorder };
}

function session(overrides: Record<string, unknown> = {}) {
  const clock = new AudioClock();
  clock.append(0, 60 * 60_000, 1_000_000);
  return {
    meetingId: 'm1',
    generation: 0,
    source: 'microphone',
    language: 'multi',
    clock,
    samplesSent: 0,
    speakerIndexes: new Map<number, number>(),
    ...overrides,
  };
}

describe('RealtimeTranscriptionService meeting-room handling', () => {
  afterEach(() => jest.useRealTimers());

  it('numbers room voices from the shared counter, so a new socket never reuses a label', async () => {
    let next = 0;
    const { service, store } = setup(async () => next++);
    const first = session();
    const second = session(); // a reconnect: Deepgram starts again at speaker 0

    expect(await service.roomSpeakerIndex(first, 0)).toBe(0);
    expect(await service.roomSpeakerIndex(first, 1)).toBe(1);
    expect(await service.roomSpeakerIndex(first, 0)).toBe(0);
    expect(await service.roomSpeakerIndex(second, 0)).toBe(2);
    expect(store.nextRoomSpeakerIndex).toHaveBeenCalledTimes(3);
  });

  it('leaves a voice unlabeled when the shared counter cannot answer', async () => {
    const { service } = setup(async () => null);
    expect(await service.roomSpeakerIndex(session(), 0)).toBeNull();
  });

  it('keeps room audio on the socket audio clock that times transcript lines', () => {
    const { service, recorder } = setup(async () => 0);
    service.setMeetingMode('m1', 'MEETING_ROOM');
    const pcm = Buffer.alloc(3200);
    const chunk = { sampleRate: 16_000, channels: 1 };

    service.keepRoomAudio(session({ samplesSent: 16_000 * 5 }), chunk, pcm);

    expect(recorder.append).toHaveBeenCalledWith('m1', 1_005_000, pcm);
  });

  it('stores the kept room audio when the microphone socket closes, however it closed', () => {
    const { service, recorder } = setup(async () => 0);
    const handlers: Record<string, () => void> = {};
    const connection = { on: (event: string, handler: () => void) => (handlers[event] = handler) };

    service.setupConnectionHandlers(session({ connection, processingTail: Promise.resolve() }));
    handlers.close!();

    expect(recorder.flush).toHaveBeenCalledWith('m1');
  });

  it('stores no room audio when a system socket closes', () => {
    const { service, recorder } = setup(async () => 0);
    const handlers: Record<string, () => void> = {};
    const connection = { on: (event: string, handler: () => void) => (handlers[event] = handler) };

    service.setupConnectionHandlers(
      session({ source: 'system', connection, processingTail: Promise.resolve() }),
    );
    handlers.close!();

    expect(recorder.flush).not.toHaveBeenCalled();
  });

  it('stores the kept room audio when closing the microphone session fails', async () => {
    // The close waiter's own timeout stays pending after the failure.
    jest.useFakeTimers();
    const { service, recorder } = setup(async () => 0);
    const connection = {
      sendCloseStream: () => {
        throw new Error('socket gone');
      },
      close: jest.fn(),
    };
    service.sessions.set('m1:g0:microphone', session({ connection, liveLineId: null }));

    await service.gracefullyCloseSession('m1', 'microphone', 0);

    expect(connection.close).toHaveBeenCalled();
    expect(recorder.flush).toHaveBeenCalledWith('m1');
  });

  it('keeps no audio for standard meetings, system audio or Persian sessions', () => {
    const { service, recorder } = setup(async () => 0);
    const chunk = { sampleRate: 16_000, channels: 1 };
    service.keepRoomAudio(session(), chunk, Buffer.alloc(10));
    service.setMeetingMode('m1', 'MEETING_ROOM');
    service.keepRoomAudio(session({ source: 'system' }), chunk, Buffer.alloc(10));
    service.keepRoomAudio(session({ language: 'fa' }), chunk, Buffer.alloc(10));
    expect(recorder.append).not.toHaveBeenCalled();
  });
});
