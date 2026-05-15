jest.mock('@paralleldrive/cuid2', () => ({
  createId: jest.fn(() => 'test-id'),
}));

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(() => 'eq-condition'),
}));

jest.mock('../database', () => ({
  DrizzleService: class {},
  meetings: { id: 'meeting-id' },
}));

jest.mock('../meetings/meetings.service', () => ({
  MeetingsService: class {},
}));

import { AppWebSocketGateway } from './websocket.gateway';

describe('AppWebSocketGateway audio chunk rejections', () => {
  it('rejects chunk with org mismatch', async () => {
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              id: 'meeting-1',
              organizationId: 'org-meeting',
              status: 'IN_PROGRESS',
              actualStart: new Date(),
            },
          ]),
        }),
      }),
    });

    const drizzle = { db: { select } };
    const wsService = {
      emitRealtimeTranscript: jest.fn(),
      emitAudioChunkReceived: jest.fn(),
    };
    const realtimeTranscription = {
      providerName: 'deepgram',
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn(),
      closeAllSessions: jest.fn(),
      unregisterCallback: jest.fn(),
    };
    const speechInputTranscription = {
      isAvailable: jest.fn().mockReturnValue(true),
      hasSession: jest.fn().mockReturnValue(false),
      startSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn(),
      registerCallback: jest.fn(),
      registerErrorCallback: jest.fn(),
      unregisterCallback: jest.fn(),
      processAudioChunk: jest.fn(),
    };
    const meetingsService = { endMeeting: jest.fn() };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
      wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
      realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
      speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
      meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
    );

    const client = {
      id: 'socket-1',
      data: {
        authenticated: true,
        userId: 'user-1',
        organizationId: 'org-socket',
      },
      rooms: new Set<string>(),
      join: jest.fn().mockResolvedValue(undefined),
    };

    const result = await gateway.handleAudioChunk(
      client as unknown as Parameters<typeof gateway.handleAudioChunk>[0],
      {
        meetingId: 'meeting-1',
        sequenceNumber: 7,
        source: 'system',
        timestamp: Date.now(),
        duration: 0.5,
        sampleRate: 16000,
        channels: 1,
        samples: 8000,
        data: 'AAAA',
      },
    );

    expect(result).toEqual({ success: false, error: 'Meeting not found' });
    expect(realtimeTranscription.processAudioChunk).not.toHaveBeenCalled();
    expect(wsService.emitAudioChunkReceived).not.toHaveBeenCalled();
  });

  it('finalizes a meeting when the authenticated audio stream ends', async () => {
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              id: 'meeting-1',
              organizationId: 'org-1',
              status: 'IN_PROGRESS',
              actualStart: new Date(),
            },
          ]),
        }),
      }),
    });

    const drizzle = { db: { select } };
    const wsService = {
      emitRealtimeTranscript: jest.fn(),
      emitAudioChunkReceived: jest.fn(),
    };
    const realtimeTranscription = {
      providerName: 'deepgram',
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn(),
      closeAllSessions: jest.fn(),
      unregisterCallback: jest.fn(),
    };
    const speechInputTranscription = {
      isAvailable: jest.fn().mockReturnValue(true),
      hasSession: jest.fn().mockReturnValue(false),
      startSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn(),
      registerCallback: jest.fn(),
      registerErrorCallback: jest.fn(),
      unregisterCallback: jest.fn(),
      processAudioChunk: jest.fn(),
    };
    const meetingsService = { endMeeting: jest.fn().mockResolvedValue({ id: 'meeting-1' }) };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
      wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
      realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
      speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
      meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
    );

    const client = {
      id: 'socket-2',
      data: {
        authenticated: true,
        userId: 'user-2',
        organizationId: 'org-1',
      },
      rooms: new Set<string>(),
      join: jest.fn().mockResolvedValue(undefined),
    };

    const result = await gateway.handleAudioEnd(
      client as unknown as Parameters<typeof gateway.handleAudioEnd>[0],
      { meetingId: 'meeting-1' },
    );

    expect(result).toEqual({ success: true });
    expect(realtimeTranscription.closeAllSessions).toHaveBeenCalledWith('meeting-1');
    expect(realtimeTranscription.unregisterCallback).toHaveBeenCalledWith('meeting-1');
    expect(meetingsService.endMeeting).toHaveBeenCalledWith('meeting-1', 'org-1', {
      source: 'audio_end',
    });
  });

  it('starts and stops a speech input session for an authenticated client', async () => {
    const drizzle = { db: { select: jest.fn() } };
    const wsService = {
      emitRealtimeTranscript: jest.fn(),
      emitAudioChunkReceived: jest.fn(),
      emitSpeechInputStarted: jest.fn(),
      emitSpeechInputStopped: jest.fn(),
      emitSpeechInputTranscript: jest.fn(),
      emitSpeechInputError: jest.fn(),
    };
    const realtimeTranscription = {
      providerName: 'deepgram',
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn(),
      closeAllSessions: jest.fn(),
      unregisterCallback: jest.fn(),
    };
    const speechInputTranscription = {
      isAvailable: jest.fn().mockReturnValue(true),
      hasSession: jest.fn().mockReturnValue(true),
      startSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn(),
      registerCallback: jest.fn(),
      registerErrorCallback: jest.fn(),
      unregisterCallback: jest.fn(),
      processAudioChunk: jest.fn(),
    };
    const meetingsService = { endMeeting: jest.fn() };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
      wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
      realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
      speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
      meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
    );

    const client = {
      id: 'socket-2',
      data: {
        authenticated: true,
        userId: 'user-2',
        organizationId: 'org-2',
      },
      rooms: new Set<string>(),
      join: jest.fn().mockImplementation(async (room: string) => {
        client.rooms.add(room);
      }),
      leave: jest.fn().mockImplementation(async (room: string) => {
        client.rooms.delete(room);
      }),
    };

    const started = await gateway.handleSpeechInputStart(
      client as unknown as Parameters<typeof gateway.handleSpeechInputStart>[0],
      {},
    );

    expect(started.success).toBe(true);
    expect(started.sessionId).toEqual(expect.any(String));
    expect(client.join).toHaveBeenCalledWith(`speech-input:${started.sessionId as string}`);
    expect(speechInputTranscription.registerCallback).toHaveBeenCalledWith(
      started.sessionId,
      expect.any(Function),
    );
    expect(speechInputTranscription.registerErrorCallback).toHaveBeenCalledWith(
      started.sessionId,
      expect.any(Function),
    );
    expect(speechInputTranscription.startSession).toHaveBeenCalledWith(started.sessionId);
    expect(wsService.emitSpeechInputStarted).toHaveBeenCalledWith(started.sessionId, {
      sessionId: started.sessionId,
    });

    const stopped = await gateway.handleSpeechInputStop(
      client as unknown as Parameters<typeof gateway.handleSpeechInputStop>[0],
      { sessionId: started.sessionId },
    );

    expect(stopped).toEqual({ success: true });
    expect(speechInputTranscription.stopSession).toHaveBeenCalledWith(started.sessionId);
    expect(wsService.emitSpeechInputStopped).toHaveBeenCalledWith(started.sessionId, {
      sessionId: started.sessionId,
    });
    expect(client.leave).toHaveBeenCalledWith(`speech-input:${started.sessionId as string}`);
  });
});
